//! The pushes for the account (see `crate::push`).
//!
//! A push is handled once what it produced is durable: a notification or a
//! clear only when a notifier that keeps a record of what it showed (a
//! subscriber of `notifications` with `acknowledges`) acknowledged it
//! (`notifications.ack`), a decision that nothing is to be shown at once.
//! Anything else is a failure, and the push is handed over again later: an
//! event told already is then sent again, which a notifier takes as the
//! same notification.
//!
//! While the account's sync runs, the sync judges what it brings; a push
//! waits a moment for the sync to judge its event, and fetches the event
//! itself when it does not (a sync that is stalled, offline, or that took
//! the event in silently in the first answer of a run). Otherwise the push
//! fetches the event with the SDK's notification client, which in one
//! process with the sync takes the sync's turn at the keys while the sync
//! is stopped (or waits for the running one), and the event is judged by
//! this device's rules (`notifications::notice`), never by the homeserver's
//! push rules. A room this device does not know yet (joined elsewhere) is
//! taken from what the notification client fetched.
//!
//! An event that cannot be read in time is told as unread, at the level a
//! message of the room has (`notice_unreadable_by`; an edit and a reply kept
//! to its thread are not told), and kept, by its ID, also for the next run:
//! once a key of its room arrives (with a later push, or the sync), it is
//! fetched again and told with what it says now, which replaces the first
//! notification; where it does not notify (any more: redacted, its sender
//! ignored, the room left), the first is taken down
//! (`readElsewhere` with its event). Once a push is handled, Android may stop
//! or end the process at once, so a push is handled only after the kept
//! events whose keys are here were told (`read_kept`), and one is kept until
//! a notifier acknowledged what it says.
//!
//! A count of zero closes existing notifications. An event a later push
//! brings is checked against the account's own receipts and read marker.
//! A push of a count, zero or not, holds up no event: an event's push waits
//! for none (`Order`), what a count asks the homeserver goes over a
//! connection of its own (`checking_client`), and what it takes down leaves
//! what was told since (`ReadElsewhere::through`).
//!
//! In a browser no push reaches the account (`Backend::push` is native
//! only), but a sync's event whose key comes late is told and read again
//! here all the same: what only a push uses is compiled there, and left out
//! of the build by the linker.
#![cfg_attr(target_family = "wasm", allow(dead_code))]

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use dirac_protocol::{
    BackendError, ErrorCode,
    notifications::{AckParams, Notification},
    push::ReadElsewhere,
};
use futures_util::{StreamExt, pin_mut};
use matrix_sdk::{
    Room, RoomState,
    config::RequestConfig,
    deserialized_responses::{EncryptionInfo, TimelineEvent},
    ruma::api::client::sync::sync_events::msc4186 as http,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, OwnedUserId, RoomId, assign,
        events::{AnySyncTimelineEvent, StateEventType, room::member::StrippedRoomMemberEvent},
        presence::PresenceState,
        serde::Raw,
        time::Instant,
        uint,
    },
    sync::RoomUpdates,
};
use matrix_sdk_ui::notification_client::{
    AccountData, NotificationClient, NotificationClientTimeouts, NotificationItemsRequest,
    NotificationProcessSetup, NotificationStatus, RawNotificationEvent,
};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast::{self, error::RecvError};

use super::{
    Active,
    blocked_mentions::{ForPush, Lookups},
    elsewhere::{Order, Place},
    ledger::{Judged, held_notification_was_read, notification_id_was_read, notification_judged},
    notification_text::message_text,
    notifications::{
        Recent, Telling, is_redacted, notice_by, notice_unreadable_by, settle, tell,
        tell_unless_deleted,
    },
};
use crate::{
    conn::Emitter,
    host::Host,
    push::{Push, PushOutcome},
};

/// How many events told unread are kept to tell again, the newest.
const UNREAD_KEPT: usize = 64;

/// How long a push waits for a running sync to judge its event before it
/// fetches the event itself. One that works brings it well within this; one
/// stalled on a connection that died must not hold the notification up.
#[cfg(not(test))]
const SYNC_GRACE: Duration = Duration::from_secs(2);
#[cfg(test)]
const SYNC_GRACE: Duration = Duration::from_millis(80);

/// How long a pushed event's key may take before the event is told unread.
/// The key comes before its message as a rule, so this is for one the
/// sender's homeserver is late with; it is waited for again once the event
/// is told, and what it says then replaces that.
#[cfg(not(test))]
const KEY_PATIENCE: Duration = Duration::from_secs(3);
#[cfg(test)]
const KEY_PATIENCE: Duration = Duration::from_millis(100);

/// How long events kept unread wait for the pushes under way, whose requests
/// would otherwise queue behind theirs, and how long after the account
/// started the first may: a push that started it is handed over by then.
const RETRY_YIELD: Duration = Duration::from_secs(30);
#[cfg(not(test))]
const RETRY_AFTER_START: Duration = Duration::from_secs(1);
#[cfg(test)]
const RETRY_AFTER_START: Duration = Duration::from_millis(40);

/// How long a push to look for a verification request has it looked for, and
/// how many answers of the homeserver are read when none of them held one.
const LOOK_FOR_REQUEST: Duration = Duration::from_secs(20);
const LOOKS_FOR_REQUEST: usize = 2;

/// How long a push may take at its end to read the events kept unread whose
/// keys are here: none is, as a rule, and one takes a fraction of a second.
const KEPT_PATIENCE: Duration = Duration::from_secs(6);

/// How long a notifier may take to acknowledge what a kept event says, or
/// the notification without its content before it.
const RETOLD_PATIENCE: Duration = Duration::from_secs(5);

/// How long an event fetched again, once its key arrived, may take.
const REFETCH_PATIENCE: Duration = Duration::from_secs(15);

/// How long after a push came the account's read of its event on another
/// device is waited for, where the user was in its room on one lately
/// (`elsewhere`): the phone often has the event before that device showed it.
const READ_WAIT: Duration = Duration::from_millis(1500);

/// How often at most the push of an event also has what was told before
/// checked against the receipts (`tidy`).
const TIDY_BETWEEN: Duration = Duration::from_secs(20);

/// How many rooms told of are checked, those told of last: as many as
/// Android shows notifications of an app.
const ROOMS_CHECKED: usize = 50;

/// How long such a check may take. One that cannot be answered now is made
/// again, and must not hold up the next alert.
const CHECK_BUDGET: Duration = Duration::from_secs(10);

const ENCRYPTED: &str = "m.room.encrypted";

/// The key the events told unread are kept under, IDs only, so that a
/// process ended between two pushes still tells them once readable.
pub(crate) fn unread_key(slot: &str) -> String {
    format!("push-unread/{slot}")
}

/// The key the notifications told are listed under, IDs only (never what
/// they say), so that a clear in a later run of the process still judges
/// what an earlier one posted.
pub(crate) fn posted_key(slot: &str) -> String {
    format!("push-posted/{slot}")
}

/// The key the deletions learned before the list of what was told was taken
/// in are written under, until it is: a process that stops first leaves
/// them to the next.
pub(crate) fn early_key(slot: &str) -> String {
    format!("push-deleted-early/{slot}")
}

/// A deletion learned before the list of an earlier run was taken in.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Early {
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
    /// What was told of the event itself is owed a take-down, not only
    /// what was told of its edits.
    #[serde(default)]
    itself: bool,
}

/// How many notifications told are listed per room, the newest (a room's
/// newest read reads the older ones), and for how many rooms, those told
/// last: more than Android shows at once.
const POSTED_PER_ROOM: usize = 8;
const POSTED_ROOMS: usize = 256;
/// How many deleted, still to be taken down, are kept besides, the newest.
const POSTED_DELETED: usize = 256;

/// Keeps the newest `POSTED_PER_ROOM` of each room, of the newest
/// `POSTED_ROOMS` rooms; never a room's newest for an older room's. Those
/// deleted are kept apart, until they are taken down.
fn trim_posted(posted: &mut Vec<Posted>) {
    let mut per_room: std::collections::HashMap<OwnedRoomId, usize> = Default::default();
    let mut keep = vec![false; posted.len()];
    let mut deleted = 0;
    for (at, p) in posted.iter().enumerate().rev() {
        if p.deleted {
            deleted += 1;
            keep[at] = deleted <= POSTED_DELETED;
            continue;
        }
        let rooms = per_room.len();
        let count = per_room.entry(p.room_id.clone()).or_insert_with(|| 0);
        if *count == 0 && rooms >= POSTED_ROOMS {
            per_room.remove(&p.room_id);
            continue;
        }
        if *count < POSTED_PER_ROOM {
            *count += 1;
            keep[at] = true;
        }
    }
    let mut at = 0;
    posted.retain(|_| {
        at += 1;
        keep[at - 1]
    });
}

/// What a check of notifications told against the receipts found.
struct Checked {
    unread: HashSet<OwnedEventId>,
    /// Where not everything could be checked; what could not counts as
    /// unread.
    unsure: HashSet<OwnedRoomId>,
}

/// A notification told, as listed for later runs.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Posted {
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
    /// The message it edits, for an edit: deleted, it takes this down too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    edits: Option<OwnedEventId>,
    /// Deleted: taken down again until a notifier acknowledges that, also
    /// in a later run.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    deleted: bool,
    /// The account's receipts in the room when this, unread by them, was
    /// last checked: as long as they are the same, it is unread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unread_by: Option<Vec<OwnedEventId>>,
}

/// An event told unread, or kept to judge once it can be read.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Kept {
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
    /// A notification without its content went out for it.
    shown: bool,
    /// The session of the key that reads it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
}

/// The session whose key reads an encrypted event.
fn session_of(event: &Raw<AnySyncTimelineEvent>) -> Option<String> {
    #[derive(Deserialize)]
    struct Content {
        session_id: Option<String>,
    }
    event
        .get_field::<Content>("content")
        .ok()
        .flatten()?
        .session_id
}

/// What reading a kept event again came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Reread {
    /// What it says went out: done once a notifier acknowledges it.
    Told,
    /// Nothing more is owed for it.
    Settled,
    /// Its key is missing, or does not read it.
    Unreadable,
    /// It could not be fetched or judged now.
    Later,
}

pub(crate) struct Pushes {
    host: Arc<dyn Host>,
    slot: String,
    /// The client that fetches pushed events, made for the first; pushes
    /// use it at once, each on its own.
    client: tokio::sync::OnceCell<Arc<NotificationClient>>,
    /// The client that checks what was read of what was told
    /// (`checking_client`), made for the first check.
    checking: tokio::sync::OnceCell<Arc<NotificationClient>>,
    /// The pushes under way, in the order they were handed over.
    order: Arc<Order>,
    /// What the pushes under way found out of blocked mentions, by event:
    /// one that judges its event again asks the homeserver once.
    lookups: Handoffs,
    read_elsewhere: broadcast::Sender<ReadElsewhere>,
    seq: AtomicU64,
    /// Events that could not be read, to judge again once they can.
    unread: Mutex<Vec<Kept>>,
    /// Whether what an earlier run kept was taken into `unread`: nothing is
    /// written before, which would lose it.
    unread_in: tokio::sync::Mutex<bool>,
    /// The kept events being read again.
    rereading: Mutex<HashSet<OwnedEventId>>,
    /// Kept events the key here does not read (it starts after them): not
    /// fetched again with each push, only once another key comes.
    unreadable: Mutex<HashSet<OwnedEventId>>,
    /// Keeps the writes of `unread` in order.
    saving: tokio::sync::Mutex<()>,
    /// How many subscribers acknowledge what they take.
    acknowledgers: Arc<AtomicUsize>,
    /// What they acknowledged: event IDs, and `readElsewhere` values.
    acked: Mutex<(Recent<String>, Recent<u64>)>,
    /// Woken when anything a push may wait on changed.
    wake: tokio::sync::Notify,
    /// The notifications told, this run's and those an earlier run listed.
    posted: Mutex<Vec<Posted>>,
    /// Whether an earlier run's list was taken in.
    posted_loaded: tokio::sync::Mutex<bool>,
    /// Whether `posted` holds what an earlier run listed: set under its
    /// lock, as it is taken in.
    posted_in: AtomicBool,
    /// The events deleted before an earlier run's list was taken in, to
    /// mark what it lists of them, and of their edits, once it is
    /// (`mark_deleted`). Locked after `posted`.
    deleted_early: Mutex<Vec<Early>>,
    /// Keeps the writes of `deleted_early` in order; whether what an earlier
    /// process wrote of it was taken in.
    early_saving: tokio::sync::Mutex<bool>,
    /// What is written of `deleted_early` may still be on disk, to remove
    /// once the list that took it in is.
    early_stale: AtomicBool,
    /// Woken when `posted` changed, to write it.
    posted_changed: tokio::sync::Notify,
    /// Woken when an event told was deleted, to take it down.
    withdrawn: tokio::sync::Notify,
    /// Counts the changes of `posted`; and the count it had when it was
    /// last written.
    posted_gen: AtomicU64,
    posted_saved: AtomicU64,
    /// The invitations pushes told, the newest, to tell again for a push
    /// handed over again before a notifier acknowledged them: an
    /// invitation has no event this device can fetch again.
    invites: Mutex<std::collections::VecDeque<Notification>>,
    /// Held while a push waits for a read on another device: one small sync
    /// at a time.
    reading: tokio::sync::Mutex<()>,
    /// When what was told before was last checked against the receipts
    /// (`Active::tidy`).
    tidied: Mutex<Option<Instant>>,
}

/// How many invitations told by a push are kept to tell again.
const INVITES_KEPT: usize = 64;

/// The pushes under way by event, each with what its lookups found
/// (`blocked_mentions::Lookups`), and how many hand it over at once.
#[derive(Default)]
struct Handoffs(Arc<Mutex<HashMap<OwnedEventId, (usize, Lookups)>>>);

impl Handoffs {
    /// The event's, for as long as the guard is held.
    fn enter(&self, id: &OwnedEventId) -> HandoffGuard {
        self.0
            .lock()
            .unwrap()
            .entry(id.clone())
            .or_insert_with(|| (0, Lookups::default()))
            .0 += 1;
        HandoffGuard {
            map: self.0.clone(),
            id: id.clone(),
        }
    }

    /// What the pushes of `id` under way found, if any is.
    fn of(&self, id: &OwnedEventId) -> Option<Lookups> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .map(|(_, lookups)| lookups.clone())
    }
}

struct HandoffGuard {
    map: Arc<Mutex<HashMap<OwnedEventId, (usize, Lookups)>>>,
    id: OwnedEventId,
}

impl Drop for HandoffGuard {
    fn drop(&mut self) {
        let mut map = self.map.lock().unwrap();
        if let Some((count, _)) = map.get_mut(&self.id) {
            *count -= 1;
            if *count == 0 {
                map.remove(&self.id);
            }
        }
    }
}

/// A subscriber that acknowledges, for as long as it is held.
pub(crate) struct Acknowledger(Arc<AtomicUsize>);

impl Drop for Acknowledger {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Pushes {
    pub(crate) fn new(host: Arc<dyn Host>, slot: String) -> Self {
        Self {
            host,
            slot,
            client: Default::default(),
            checking: Default::default(),
            order: Default::default(),
            lookups: Default::default(),
            // A clear can take down an event in each room it leaves.
            read_elsewhere: broadcast::channel(256).0,
            seq: AtomicU64::new(0),
            unread: Default::default(),
            unread_in: Default::default(),
            rereading: Default::default(),
            unreadable: Default::default(),
            saving: Default::default(),
            acknowledgers: Default::default(),
            acked: Default::default(),
            wake: Default::default(),
            invites: Default::default(),
            reading: Default::default(),
            tidied: Default::default(),
            posted: Default::default(),
            posted_loaded: Default::default(),
            posted_in: AtomicBool::new(false),
            deleted_early: Default::default(),
            early_saving: Default::default(),
            early_stale: AtomicBool::new(false),
            posted_changed: Default::default(),
            withdrawn: Default::default(),
            posted_gen: AtomicU64::new(0),
            posted_saved: AtomicU64::new(0),
        }
    }

    /// Lists a notification told, for clears of this run and later ones;
    /// `edits`, the message it edits, for an edit.
    pub(crate) fn note_posted(
        &self,
        room_id: OwnedRoomId,
        event_id: OwnedEventId,
        edits: Option<OwnedEventId>,
    ) {
        {
            let mut posted = self.posted.lock().unwrap();
            if let Some(p) = posted.iter_mut().find(|p| p.event_id == event_id) {
                if p.edits.is_some() || edits.is_none() {
                    return;
                }
                p.edits = edits;
            } else {
                posted.push(Posted {
                    room_id,
                    event_id,
                    edits,
                    deleted: false,
                    unread_by: None,
                });
                trim_posted(&mut posted);
            }
        }
        self.posted_gen.fetch_add(1, Ordering::SeqCst);
        self.posted_changed.notify_one();
    }

    /// Marks what was told of the edits of `id`, and with `itself` of `id`,
    /// deleted: taken down until a notifier acknowledges that
    /// (`withdrawn_task`), in this run or a later one. Says whether `id`
    /// itself is listed. Before an earlier run's list is taken in, nothing
    /// is known not to be listed: `id` is listed deleted (with `itself`),
    /// and what the earlier list holds of it and of its edits is marked as
    /// it comes in.
    fn mark_deleted(&self, room_id: &RoomId, id: &EventId, itself: bool) -> bool {
        let (listed, changed) = {
            let mut posted = self.posted.lock().unwrap();
            let taken_in = self.posted_in.load(Ordering::SeqCst);
            if !taken_in {
                let mut early = self.deleted_early.lock().unwrap();
                let one = Early {
                    room_id: room_id.to_owned(),
                    event_id: id.to_owned(),
                    itself,
                };
                if !early.contains(&one) {
                    early.push(one);
                }
            }
            let mut listed = false;
            let mut changed = false;
            for p in posted.iter_mut() {
                listed |= p.event_id == id;
                if ((itself && p.event_id == id) || p.edits.as_deref() == Some(id)) && !p.deleted {
                    p.deleted = true;
                    changed = true;
                }
            }
            if !taken_in && itself && !listed {
                posted.push(Posted {
                    room_id: room_id.to_owned(),
                    event_id: id.to_owned(),
                    edits: None,
                    deleted: true,
                    unread_by: None,
                });
                changed = true;
            }
            if changed {
                trim_posted(&mut posted);
            }
            // Not taken in yet: taken down at once too, whatever the list.
            (listed && taken_in, changed)
        };
        if changed {
            self.posted_gen.fetch_add(1, Ordering::SeqCst);
            self.posted_changed.notify_one();
            self.withdrawn.notify_one();
        }
        listed
    }

    /// `mark_deleted`; before the list is taken in, what is learned is on
    /// disk before this returns: a process stopped before the list could be
    /// read leaves it to the next.
    pub(crate) async fn note_deleted(&self, room_id: &RoomId, id: &EventId, itself: bool) -> bool {
        let listed = self.mark_deleted(room_id, id, itself);
        if !self.posted_in.load(Ordering::SeqCst) {
            self.save_deleted_early().await;
        }
        listed
    }

    /// Takes in what an earlier process wrote of `deleted_early`, once, with
    /// `early_saving` held (`read`). Says whether it is in.
    async fn read_early(&self, read: &mut bool) -> bool {
        if *read {
            return true;
        }
        let stored = match self.host.load(&early_key(&self.slot)).await {
            Ok(Some(json)) => serde_json::from_str::<Vec<Early>>(&json).unwrap_or_default(),
            Ok(None) => Vec::new(),
            Err(error) => {
                tracing::warn!(%error, "could not read the deletions owed");
                return false;
            }
        };
        if !stored.is_empty() {
            self.early_stale.store(true, Ordering::SeqCst);
            let mut early = self.deleted_early.lock().unwrap();
            for one in stored {
                if !early.contains(&one) {
                    early.push(one);
                }
            }
        }
        *read = true;
        true
    }

    /// Writes `deleted_early` down, with what an earlier process wrote.
    async fn save_deleted_early(&self) {
        let mut read = self.early_saving.lock().await;
        if !self.read_early(&mut read).await {
            return;
        }
        let early = self.deleted_early.lock().unwrap().clone();
        if early.is_empty() {
            return;
        }
        let saved = match serde_json::to_string(&early) {
            Ok(json) => self.host.save(&early_key(&self.slot), &json).await,
            Err(error) => Err(error.to_string()),
        };
        match saved {
            Ok(()) => self.early_stale.store(true, Ordering::SeqCst),
            Err(error) => tracing::warn!(%error, "could not write down the deletions owed"),
        }
    }

    /// Removes what is written of `deleted_early`, once the list that took
    /// it in is on disk.
    async fn drop_early(&self) {
        if !self.early_stale.load(Ordering::SeqCst) {
            return;
        }
        let _order = self.early_saving.lock().await;
        if !self.posted_in.load(Ordering::SeqCst) || !self.deleted_early.lock().unwrap().is_empty()
        {
            return;
        }
        match self.host.remove(&early_key(&self.slot)).await {
            Ok(()) => self.early_stale.store(false, Ordering::SeqCst),
            Err(error) => tracing::warn!(%error, "could not remove the deletions owed"),
        }
    }

    /// The notifications told of events deleted since, still to be taken
    /// down.
    fn owed_withdrawals(&self) -> Vec<Posted> {
        self.posted
            .lock()
            .unwrap()
            .iter()
            .filter(|p| p.deleted)
            .cloned()
            .collect()
    }

    /// Whether the list as it was when `count` was current is on disk.
    fn posted_saved(&self, count: u64) -> bool {
        self.posted_saved.load(Ordering::SeqCst) >= count
    }

    /// Lists a notification about to be told and waits until the list is
    /// on disk: a process that ends right after it is told still knows of
    /// it in the next run. A list that cannot be written does not hold the
    /// notification back.
    pub(crate) async fn record_posted(
        &self,
        room_id: OwnedRoomId,
        event_id: OwnedEventId,
        edits: Option<OwnedEventId>,
    ) {
        self.note_posted(room_id, event_id, edits);
        let count = self.posted_gen.load(Ordering::SeqCst);
        if self.load_posted().await && !self.posted_saved(count) {
            self.save_posted().await;
        }
    }

    /// Keeps the receipts by which what is listed of these rooms is unread.
    fn note_unread_by(&self, checked: HashMap<OwnedRoomId, Vec<OwnedEventId>>) {
        if checked.is_empty() {
            return;
        }
        for p in self.posted.lock().unwrap().iter_mut() {
            if let Some(receipts) = checked.get(&p.room_id) {
                p.unread_by = Some(receipts.clone());
            }
        }
        self.posted_gen.fetch_add(1, Ordering::SeqCst);
        self.posted_changed.notify_one();
    }

    /// Takes an event off the list: read before it was told.
    pub(crate) fn unlist_posted(&self, id: OwnedEventId) {
        self.forget_posted(&HashSet::from([id]));
    }

    /// Takes these events off the list: closed.
    fn forget_posted(&self, gone: &HashSet<OwnedEventId>) {
        let changed = {
            let mut posted = self.posted.lock().unwrap();
            let before = posted.len();
            posted.retain(|p| !gone.contains(&p.event_id));
            posted.len() != before
        };
        if changed {
            self.posted_gen.fetch_add(1, Ordering::SeqCst);
            self.posted_changed.notify_one();
        }
    }

    /// Takes in what an earlier run listed, once; says whether it is in.
    /// A list that cannot be read now is read again later, and nothing is
    /// written over it meanwhile.
    async fn load_posted(&self) -> bool {
        let mut loaded = self.posted_loaded.lock().await;
        if *loaded {
            return true;
        }
        // What an earlier process learned deleted before it could read the
        // list, first: it goes with the list.
        if !self.read_early(&mut *self.early_saving.lock().await).await {
            return false;
        }
        let stored = match self.host.load(&posted_key(&self.slot)).await {
            // One that cannot be parsed can never be.
            Ok(Some(json)) => serde_json::from_str::<Vec<Posted>>(&json).unwrap_or_default(),
            Ok(None) => Vec::new(),
            Err(error) => {
                tracing::warn!(%error, "could not read the notifications told");
                return false;
            }
        };
        {
            let mut posted = self.posted.lock().unwrap();
            let mine = std::mem::take(&mut *posted);
            *posted = stored;
            for p in mine {
                match posted.iter_mut().find(|q| q.event_id == p.event_id) {
                    Some(q) => {
                        q.deleted |= p.deleted;
                        if q.edits.is_none() {
                            q.edits = p.edits;
                        }
                    }
                    None => posted.push(p),
                }
            }
            // Deleted before it came in, in this process or one before:
            // what it lists of them, and of their edits, is owed a take-down
            // too, and an event itself, listed or not.
            let early = std::mem::take(&mut *self.deleted_early.lock().unwrap());
            for one in early.iter().filter(|one| one.itself) {
                if !posted.iter().any(|p| p.event_id == one.event_id) {
                    posted.push(Posted {
                        room_id: one.room_id.clone(),
                        event_id: one.event_id.clone(),
                        edits: None,
                        deleted: true,
                        unread_by: None,
                    });
                }
            }
            for p in posted.iter_mut() {
                if early.iter().any(|one| {
                    one.event_id == p.event_id || p.edits.as_ref() == Some(&one.event_id)
                }) {
                    p.deleted = true;
                }
            }
            trim_posted(&mut posted);
            self.posted_in.store(true, Ordering::SeqCst);
        }
        *loaded = true;
        self.posted_gen.fetch_add(1, Ordering::SeqCst);
        self.posted_changed.notify_one();
        // What an earlier run owed taken down.
        self.withdrawn.notify_one();
        // On disk with what it took in before that is let go.
        self.write_posted().await;
        true
    }

    /// Writes the list as it is now, once an earlier run's is taken in.
    async fn save_posted(&self) -> bool {
        if !*self.posted_loaded.lock().await {
            return false;
        }
        self.write_posted().await
    }

    /// Writes the list as it is now; then what it took in of the deletions
    /// learned before it is no longer needed on disk.
    async fn write_posted(&self) -> bool {
        let _order = self.saving.lock().await;
        let (count, json) = {
            let posted = self.posted.lock().unwrap();
            (
                self.posted_gen.load(Ordering::SeqCst),
                serde_json::to_string(&*posted),
            )
        };
        let key = posted_key(&self.slot);
        let saved = match json {
            Ok(json) if json == "[]" => self.host.remove(&key).await,
            Ok(json) => self.host.save(&key, &json).await,
            Err(error) => Err(error.to_string()),
        };
        match saved {
            Ok(()) => {
                self.posted_saved.fetch_max(count, Ordering::SeqCst);
                self.wake();
                drop(_order);
                self.drop_early().await;
                true
            }
            Err(error) => {
                tracing::warn!(%error, "could not list the notifications told");
                false
            }
        }
    }

    /// Wakes the pushes that wait on a judgment or an acknowledgment.
    pub(crate) fn wake(&self) {
        self.wake.notify_waiters();
    }

    /// For tests elsewhere: what goes out on `readElsewhere`.
    #[cfg(test)]
    pub(crate) fn read_elsewhere_for_tests(&self) -> broadcast::Receiver<ReadElsewhere> {
        self.read_elsewhere.subscribe()
    }

    pub(crate) fn acknowledger(&self) -> Acknowledger {
        self.acknowledgers.fetch_add(1, Ordering::SeqCst);
        self.wake();
        Acknowledger(self.acknowledgers.clone())
    }

    /// `notifications.ack`.
    pub(crate) fn ack(&self, params: AckParams) {
        {
            let mut acked = self.acked.lock().unwrap();
            for id in params.event_ids {
                acked.0.insert(id);
            }
            for seq in params.read_elsewhere {
                acked.1.insert(seq);
            }
        }
        self.wake();
    }

    fn acked_event(&self, id: &str) -> bool {
        self.acked.lock().unwrap().0.contains(&id.to_owned())
    }

    fn acked_clear(&self, seq: u64) -> bool {
        self.acked.lock().unwrap().1.contains(&seq)
    }

    fn acknowledged_by_anyone(&self) -> bool {
        self.acknowledgers.load(Ordering::SeqCst) > 0
    }

    /// Waits until `done`, or the deadline; says whether it is done.
    async fn until(&self, deadline: Instant, mut done: impl FnMut() -> bool) -> bool {
        loop {
            let notified = self.wake.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if done() {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            if matrix_sdk::timeout::timeout(notified, deadline - now)
                .await
                .is_err()
            {
                return done();
            }
        }
    }

    /// Takes in what an earlier run kept, once; says whether it is in.
    async fn load_unread(&self) -> bool {
        let mut loaded = self.unread_in.lock().await;
        if *loaded {
            return true;
        }
        let stored = match self.host.load(&unread_key(&self.slot)).await {
            Ok(Some(json)) => serde_json::from_str::<Vec<Kept>>(&json).unwrap_or_default(),
            Ok(None) => Vec::new(),
            Err(error) => {
                tracing::warn!(%error, "could not read the events told unread");
                return false;
            }
        };
        let mut unread = self.unread.lock().unwrap();
        // Older than what this run kept, in their order.
        let mut all: Vec<Kept> = stored
            .into_iter()
            .filter(|kept| !unread.iter().any(|k| k.event_id == kept.event_id))
            .collect();
        all.append(&mut unread);
        let over = all.len().saturating_sub(UNREAD_KEPT);
        all.drain(..over);
        *unread = all;
        *loaded = true;
        true
    }

    /// Writes the list as it is now.
    async fn save_unread(&self) {
        if !self.load_unread().await {
            return;
        }
        let _order = self.saving.lock().await;
        let json = serde_json::to_string(&*self.unread.lock().unwrap());
        let key = unread_key(&self.slot);
        let saved = match json {
            Ok(json) if json == "[]" => self.host.remove(&key).await,
            Ok(json) => self.host.save(&key, &json).await,
            Err(error) => Err(error.to_string()),
        };
        if let Err(error) = saved {
            tracing::warn!(%error, "could not keep the events told unread");
        }
    }

    async fn keep_unread(&self, kept: Kept) {
        self.load_unread().await;
        {
            let mut unread = self.unread.lock().unwrap();
            if let Some(old) = unread.iter().position(|k| k.event_id == kept.event_id) {
                let old = unread.remove(old);
                unread.push(Kept {
                    shown: old.shown || kept.shown,
                    ..kept
                });
            } else {
                unread.push(kept);
            }
            let over = unread.len().saturating_sub(UNREAD_KEPT);
            unread.drain(..over);
        }
        self.save_unread().await;
    }

    fn kept(&self, event_id: &OwnedEventId) -> Option<Kept> {
        self.unread
            .lock()
            .unwrap()
            .iter()
            .find(|k| k.event_id == *event_id)
            .cloned()
    }

    /// The events kept of the rooms `of` accepts.
    fn kept_of(&self, of: impl Fn(&OwnedRoomId) -> bool) -> Vec<Kept> {
        self.unread
            .lock()
            .unwrap()
            .iter()
            .filter(|k| of(&k.room_id))
            .cloned()
            .collect()
    }

    async fn forget_unread(&self, settled: &[OwnedEventId]) {
        if settled.is_empty() {
            return;
        }
        self.load_unread().await;
        self.unread
            .lock()
            .unwrap()
            .retain(|k| !settled.contains(&k.event_id));
        self.save_unread().await;
    }
}

/// Whether the homeserver refused the pushed event for good: unknown to it
/// (404) or not to be seen by the account (403). Anything else may pass.
fn refused(error: &matrix_sdk::Error) -> bool {
    crate::error::refused_with(error.as_client_api_error(), &[403, 404])
}

fn failed(code: ErrorCode, what: &str) -> PushOutcome {
    PushOutcome::Failed(BackendError::new(code, what))
}

/// What judging a retry again came to (`replay`).
enum Replayed {
    /// Told again: done once a notifier acknowledges it.
    Told,
    /// Nothing is owed, and nothing told must come down.
    Nothing,
    /// Nothing is owed once what was told of it is down.
    Withdraw,
}

/// What fetching a pushed event came to.
enum Fetched {
    /// A notification went out for it.
    Told,
    /// Nothing is to be shown.
    Nothing,
    /// Nothing is to be shown, once a notification of it that may stand
    /// from before (told in an earlier run of the process) is down.
    Withdraw,
    Failed(PushOutcome),
}

/// What fetching an event with the notification client came to. Short
/// lived: one per fetch.
#[allow(clippy::large_enum_variant)]
enum Fresh {
    Event {
        raw: Raw<AnySyncTimelineEvent>,
        info: Option<Arc<EncryptionInfo>>,
        room: Room,
        /// The room as the notification client's small sync has it now:
        /// the account's receipts and marker there.
        fresh: Option<Room>,
        /// This fetch's small sync brought the account's global data: what
        /// `fresh`'s client holds of it is as it is now. A room the
        /// notification client kept from an earlier push says nothing of it.
        current: bool,
    },
    Redacted,
    /// From someone ignored.
    FilteredOut,
    Invite(Raw<StrippedRoomMemberEvent>),
    /// The homeserver answered that the event is gone or not to be seen
    /// (a room left since, say): nothing is owed for it.
    Refused,
    Failed(PushOutcome),
}

impl Active {
    /// A pushed event the notification client found redacted: written down
    /// for the search index and the event cache, as nothing else of this
    /// device may have heard of it. If it cannot be, the push fails, to be
    /// handed over again, rather than lose the deletion with it.
    async fn pushed_event_redacted(&self, room_id: &RoomId, event_id: &EventId) -> Fetched {
        if self
            .search_deleted_seen(room_id.as_str(), [event_id.to_string()])
            .await
        {
            Fetched::Withdraw
        } else {
            Fetched::Failed(failed(
                ErrorCode::Internal,
                "could not write down that the event was deleted",
            ))
        }
    }

    /// Handles a push for the account, by `deadline`; see the module.
    pub(crate) async fn handle_push(
        self: &Arc<Self>,
        push: &Push,
        deadline: Instant,
    ) -> PushOutcome {
        #[cfg(not(target_family = "wasm"))]
        self.pusher.pushed();
        if !self.may_ask_for_push(deadline).await {
            return failed(ErrorCode::Network, "the account's session is over");
        }
        self.pushes.load_unread().await;
        // It comes before a brief sync, which holds the turn at the keys
        // that the fetch may need: such a sync ends first, waited for no
        // longer than a sync in front is to judge the event.
        let fetches = push.event_id.is_some() || push.unread.is_none();
        let _under_way = fetches.then(|| self.briefly.push());
        if fetches {
            self.briefly.out_of_the_way(SYNC_GRACE).await;
        }
        if *self.background_now.borrow()
            && let (Some(room_id), Some(event_id)) = (&push.room_id, &push.event_id)
            && let (Ok(room_id), Ok(event_id)) = (
                OwnedRoomId::try_from(room_id.as_str()),
                OwnedEventId::try_from(event_id.as_str()),
            )
        {
            self.briefly.named(room_id, event_id);
        }
        // What it finds out of the sender's setting holds for all of it, the
        // kept events read after it included.
        let _handoff = push
            .event_id
            .as_deref()
            .and_then(|id| OwnedEventId::try_from(id).ok())
            .map(|id| self.pushes.lookups.enter(&id));
        let handling = self.handle_pushed(push, deadline);
        // A browser keeps connections of its own.
        #[cfg(target_family = "wasm")]
        let outcome = handling.await;
        #[cfg(not(target_family = "wasm"))]
        let outcome = {
            let watching = crate::transport::watch_push(&self.client);
            pin_mut!(handling, watching);
            match futures_util::future::select(handling, watching).await {
                futures_util::future::Either::Left((outcome, _)) => outcome,
                futures_util::future::Either::Right((never, _)) => match never {},
            }
        };
        // One that failed is handed over again.
        if push.event_id.is_some() && !matches!(outcome, PushOutcome::Failed(_)) {
            self.read_kept(push, deadline).await;
        }
        outcome
    }

    /// Tells what the kept events say whose keys are here, with this push or
    /// since an earlier one, before the push counts as handled. In a task of
    /// the account's own, as the fetch of a push.
    async fn read_kept(self: &Arc<Self>, push: &Push, deadline: Instant) {
        if self.pushes.kept_of(|_| true).is_empty() {
            return;
        }
        let (sender, done) = tokio::sync::oneshot::channel::<()>();
        let active = self.clone();
        let pushed = push.event_id.clone();
        // The push's lookups hold for as long as these readings run.
        let handoff = pushed
            .as_deref()
            .and_then(|id| OwnedEventId::try_from(id).ok())
            .map(|id| self.pushes.lookups.enter(&id));
        self.tasks.spawn_tracked(async move {
            let _done = sender;
            let _handoff = handoff;
            let mut readable = active.readable_kept().await;
            let kept = active.pushes.kept_of(|_| true);
            // Fetching an event this device has the key of asks for no other
            // keys; one it lacks the key of did.
            if readable.len() < kept.len()
                && !kept
                    .iter()
                    .any(|k| Some(k.event_id.as_str()) == pushed.as_deref())
                && let Ok(client) = notification_client(&active).await
                && matches!(client.receive_room_keys().await, Ok(true))
            {
                readable = active.readable_kept().await;
            }
            for kept in readable {
                reread(&active, &kept, Some(deadline)).await;
            }
        });
        let patience = deadline
            .saturating_duration_since(Instant::now())
            .min(KEPT_PATIENCE);
        let _ = matrix_sdk::timeout::timeout(done, patience).await;
    }

    /// The kept events whose keys are here, not known to be of no use.
    async fn readable_kept(&self) -> Vec<Kept> {
        let mut readable = Vec::new();
        for kept in self.pushes.kept_of(|_| true) {
            if self
                .pushes
                .unreadable
                .lock()
                .unwrap()
                .contains(&kept.event_id)
            {
                continue;
            }
            let Some(session) = &kept.session_id else {
                continue;
            };
            let held = self
                .client
                .encryption()
                .has_room_key(&kept.room_id, session)
                .await;
            if matches!(held, Ok(true)) {
                readable.push(kept);
            }
        }
        readable
    }

    async fn handle_pushed(self: &Arc<Self>, push: &Push, deadline: Instant) -> PushOutcome {
        let Some(event_id) = &push.event_id else {
            // A push of the count alone: once it is zero, everything was
            // read, here or elsewhere. The count is the account's, so the
            // room a push may name does not narrow it.
            if push.unread == Some(0) {
                return self.clear(deadline).await;
            }
            // Some is still unread: homeservers send the count when it
            // changes, which a read on another device does. They do not say
            // which room was read.
            if push.unread.is_some() {
                return self.take_down_read(deadline).await;
            }
            // Neither an event nor a count: another device of the account
            // asks this one to look for its verification request.
            return self.look_for_request(deadline).await;
        };
        let Ok(event_id) = OwnedEventId::try_from(event_id.as_str()) else {
            return failed(ErrorCode::BadRequest, "not an event ID");
        };
        let Some(Ok(room_id)) = push.room_id.as_deref().map(OwnedRoomId::try_from) else {
            return failed(ErrorCode::BadRequest, "a push for an event names its room");
        };
        let place = self.pushes.order.admit(Some(room_id.clone()));
        if let Some(outcome) = self
            .told_already(&event_id, &room_id, &place, deadline)
            .await
        {
            return outcome;
        }
        // Kept unread: a key may have come since.
        if let Some(kept) = self.pushes.kept(&event_id) {
            if !place.turn(Some(deadline)).await {
                return failed(ErrorCode::Timeout, "the push did not get its turn in time");
            }
            reread(self, &kept, Some(deadline)).await;
            if let Some(outcome) = self
                .told_already(&event_id, &room_id, &place, deadline)
                .await
            {
                return outcome;
            }
            return PushOutcome::Nothing;
        }
        // The sync judges what it brings, if it brings this event soon: it
        // may be stalled, or have taken the event in silently already.
        let silent = {
            let mut told = self.told.lock().unwrap();
            let silent = told.silent.contains(&event_id);
            if !silent {
                told.awaited.insert(event_id.clone());
            }
            silent
        };
        if self.syncs_in_front() && !silent {
            let grace = deadline.min(Instant::now() + SYNC_GRACE);
            self.pushes
                .until(grace, || {
                    let told = self.told.lock().unwrap();
                    told.was_told(&event_id) || told.judged.contains(&event_id)
                })
                .await;
            if let Some(outcome) = self
                .told_already(&event_id, &room_id, &place, deadline)
                .await
            {
                return outcome;
            }
            if self.told.lock().unwrap().judged.contains(&event_id) {
                return PushOutcome::Nothing;
            }
        }
        // Fetched in a task of the account's own: should the caller stop
        // waiting, the fetch still finishes what it began (it may hold the
        // sync's turn at the keys), and it ends with the session.
        let (sender, answer) = tokio::sync::oneshot::channel();
        let active = self.clone();
        let room = room_id.clone();
        let event = event_id.clone();
        let under_way = self.briefly.push();
        // The push keeps its place until the fetch ends.
        self.tasks.spawn_tracked(async move {
            let _ = sender.send(active.fetch_pushed(&room, &event, &place, deadline).await);
            drop(place);
            drop(under_way);
            // After it, so that it holds up nothing.
            active.tidy().await;
        });
        let remaining = deadline.saturating_duration_since(Instant::now());
        match matrix_sdk::timeout::timeout(answer, remaining).await {
            Ok(Ok(Fetched::Told)) => self.acknowledged(&event_id, deadline).await,
            Ok(Ok(Fetched::Nothing)) => PushOutcome::Nothing,
            Ok(Ok(Fetched::Withdraw)) => {
                self.withdraw_confirmed(&room_id, &event_id, deadline).await
            }
            Ok(Ok(Fetched::Failed(outcome))) => outcome,
            Ok(Err(_)) => failed(ErrorCode::Cancelled, "the account's session ended"),
            Err(_) => failed(
                ErrorCode::Timeout,
                "the pushed event was not fetched in time",
            ),
        }
    }

    /// Fetches the verification request another device of the account sent
    /// to this one, which a push said to look for (see
    /// `verification::wake`), and has the notifier tell it.
    async fn look_for_request(self: &Arc<Self>, deadline: Instant) -> PushOutcome {
        let looked_until = deadline.min(Instant::now() + LOOK_FOR_REQUEST);
        #[cfg(not(target_family = "wasm"))]
        crate::transport::fresh_for_push(&self.client);
        let client = match notification_client(self).await {
            Ok(client) => client,
            Err(outcome) => return outcome,
        };
        // In a task of the account's own, as a pushed event is fetched: what
        // the sync began is finished when the caller stops waiting.
        let active = self.clone();
        let looking = async move {
            let looked = std::sync::atomic::AtomicUsize::new(0);
            let synced = client
                .sync_encryption_until(|| {
                    let times = looked.fetch_add(1, Ordering::SeqCst) + 1;
                    let verifications = &active.verifications;
                    // One told already may have ended since, which is what
                    // the push can be about: its end is looked for as a new
                    // one is.
                    let news = verifications
                        .asked_by_own_device(&active.user_id)
                        .is_some_and(|asked| !active.pushes.acked_event(&asked));
                    let asked = verifications.asked_by_own_device(&active.user_id).is_some();
                    news
                        || Instant::now() >= looked_until
                        // Sent before the push was: the first answers hold
                        // it, and it then waits for its device's keys.
                        || (times >= LOOKS_FOR_REQUEST
                            && (asked || !verifications.keeps_open_request()))
                })
                .await;
            if let Err(error) = synced {
                tracing::debug!(%error, "could not look for a verification request");
            }
        };
        let (sender, looked) = tokio::sync::oneshot::channel();
        self.tasks.spawn_tracked(async move {
            looking.await;
            let _ = sender.send(());
        });
        let mut state = self.verifications.changes();
        let patience = looked_until.saturating_duration_since(Instant::now());
        let _ = matrix_sdk::timeout::timeout(looked, patience).await;
        // With the sync running, or the keys of the device still coming, the
        // request shows a moment later.
        let settled = looked_until.min(Instant::now() + SYNC_GRACE);
        let flow_id = loop {
            if let Some(flow_id) = self.verifications.asked_by_own_device(&self.user_id) {
                break flow_id;
            }
            let left = settled.saturating_duration_since(Instant::now());
            match matrix_sdk::timeout::timeout(state.changed(), left).await {
                Ok(Ok(())) => {}
                _ => return PushOutcome::Nothing,
            }
        };
        let told = self
            .pushes
            .until(deadline, || {
                self.pushes.acked_event(&flow_id)
                    || self
                        .verifications
                        .asked_by_own_device(&self.user_id)
                        .is_none()
            })
            .await;
        if self.pushes.acked_event(&flow_id) {
            PushOutcome::Notified
        } else if told {
            // Answered or given up meanwhile.
            PushOutcome::Nothing
        } else {
            failed(
                ErrorCode::Timeout,
                "nothing acknowledged the verification request",
            )
        }
    }

    /// What a push of an event told already comes to: nothing more where a
    /// notifier acknowledged it, or the read decided it; otherwise judged
    /// again and told again as it is now, until a notifier acknowledges it,
    /// however many went out since; what is redacted comes down. `None` for
    /// an event not told.
    async fn told_already(
        &self,
        id: &OwnedEventId,
        room_id: &OwnedRoomId,
        place: &Place,
        deadline: Instant,
    ) -> Option<PushOutcome> {
        if self.pushes.acked_event(id.as_str()) {
            return Some(self.listed_on_disk(id, deadline).await);
        }
        let redacted = {
            let told = self.told.lock().unwrap();
            if !told.redacted.contains(id) && told.settled.contains(id) {
                return Some(PushOutcome::Nothing);
            }
            if !told.was_told(id) {
                return None;
            }
            told.redacted.contains(id)
        };
        if redacted {
            self.withdraw_edits_of_deleted(room_id, id).await;
            return Some(self.withdraw_confirmed(room_id, id, deadline).await);
        }
        // After the pushes of its room before it.
        if !place.turn(Some(deadline)).await {
            return Some(failed(
                ErrorCode::Timeout,
                "the push did not get its turn in time",
            ));
        }
        let room_id = room_id.clone();
        let remaining = deadline.saturating_duration_since(Instant::now());
        let replayed = match self.invitation_again(id).await {
            Some(replayed) => Ok(replayed),
            None => {
                matrix_sdk::timeout::timeout(self.replay(id, &room_id, deadline), remaining).await
            }
        };
        match replayed {
            Ok(Ok(Replayed::Told)) => Some(self.acknowledged(id, deadline).await),
            Ok(Ok(Replayed::Nothing)) => Some(PushOutcome::Nothing),
            Ok(Ok(Replayed::Withdraw)) => {
                Some(self.withdraw_confirmed(&room_id, id, deadline).await)
            }
            Ok(Err(outcome)) => Some(outcome),
            Err(_) => Some(failed(
                ErrorCode::Timeout,
                "the event could not be checked before the notification retry",
            )),
        }
    }

    /// Judges a retry again, as the event and the account are on the
    /// homeserver now, also while the normal sync is stopped: a deletion,
    /// a read here or elsewhere (of the event, or of anything after it), an
    /// ignored sender, a mute or rules by which it no longer notifies take
    /// what was told down instead. What it is told again is what it says
    /// now. A deletion the cache already knows wins immediately.
    async fn replay(
        &self,
        id: &OwnedEventId,
        room_id: &OwnedRoomId,
        deadline: Instant,
    ) -> Result<Replayed, PushOutcome> {
        let known = self.client.get_room(room_id);
        let cache = match &known {
            Some(room) => crate::util::room_event_cache(room).await,
            None => None,
        };
        if let Some((cache, _handles)) = &cache
            && matches!(cache.find_event(id).await, Ok(Some(event)) if is_redacted(&event))
        {
            return Ok(Replayed::Withdraw);
        }
        // One at a time with the fetches and clears.
        let (raw, info, room, fresh, current) = match self.fetch_fresh(room_id, id).await {
            Fresh::Event {
                raw,
                info,
                room,
                fresh,
                current,
            } => (raw, info, room, fresh, current),
            // Written down first, as for a first push: what told it is
            // gone once this retry is settled.
            Fresh::Redacted => {
                if !self
                    .search_deleted_seen(room_id.as_str(), [id.to_string()])
                    .await
                {
                    return Err(failed(
                        ErrorCode::Internal,
                        "could not write down that the event was deleted",
                    ));
                }
                return Ok(Replayed::Withdraw);
            }
            Fresh::FilteredOut | Fresh::Refused => {
                return Ok(Replayed::Withdraw);
            }
            Fresh::Invite(_) => return Ok(Replayed::Nothing),
            Fresh::Failed(outcome) => return Err(outcome),
        };
        let event = TimelineEvent::from_plaintext(raw);
        match notification_judged(&room, &event, fresh.as_ref()).await {
            Judged::Read => return Ok(Replayed::Withdraw),
            Judged::Unread => {}
            Judged::Unknown => {
                return Err(failed(
                    ErrorCode::Network,
                    "could not place the pushed event against the receipts",
                ));
            }
        }
        // What the room and the rules say of it now. Still unreadable, it
        // is told again as it was, if a message of the room still notifies.
        let sealed = event
            .raw()
            .get_field::<String>("type")
            .ok()
            .flatten()
            .as_deref()
            == Some(ENCRYPTED);
        // The push rules as the small sync brought them: a mute made in
        // another app counts.
        let rules_from = fresh
            .as_ref()
            .map_or_else(|| self.client.clone(), Room::client);
        if !sealed && edit_of_deleted(self, room_id, &event).await? {
            return Ok(Replayed::Withdraw);
        }
        let now = if sealed {
            notice_unreadable_by(self, &room, &event, &rules_from)
                .await
                .map(|now| (now, false))
        } else {
            notice_by(
                self,
                &room,
                &event,
                info.as_deref(),
                &rules_from,
                Some(ForPush {
                    current,
                    deadline,
                    lookups: self.pushes.lookups.of(id),
                }),
            )
            .await
            .map(|now| (now, true))
        };
        let Some((now, readable)) = now else {
            return Ok(Replayed::Withdraw);
        };
        // On the device's list before it goes out again.
        let target = super::unread::edited(&now.content);
        self.pushes
            .record_posted(room_id.clone(), id.clone(), target.clone())
            .await;
        // As with the late-key live path, hold the applied view and the
        // cache copy through publication. A clear can also retire the row
        // while the request is in flight, so read it under Told's lock.
        let applied = self.client.hold_applied_sync().await;
        if !applied.state.settled() {
            return Err(failed(
                ErrorCode::Cancelled,
                "the room's sync is still being applied",
            ));
        }
        // An edit of a message deleted since tells nothing.
        if let (Some((cache, _handles)), Some(target)) = (&cache, &target)
            && super::unread::removed_here(cache, target).await
        {
            return Ok(Replayed::Withdraw);
        }
        // Read by what the syncs brought meanwhile.
        if let Some(main) = self.client.get_room(room_id)
            && held_notification_was_read(&main, &event).await
        {
            return Ok(Replayed::Withdraw);
        }
        let publish = |current: Option<&TimelineEvent>| {
            if current.is_some_and(is_redacted) {
                return Ok(Replayed::Withdraw);
            }
            let mut told = self.told.lock().unwrap();
            if told.redacted.contains(id)
                || target.as_ref().is_some_and(|t| told.redacted.contains(t))
            {
                return Ok(Replayed::Withdraw);
            }
            if told.settled.contains(id) || self.pushes.acked_event(id.as_str()) {
                return Ok(Replayed::Nothing);
            }
            // What it says now; still unreadable, as it was told, unless it
            // is no longer kept or its previous mention metadata is stale for
            // a sender whose mentions are now blocked.
            let stale_blocked = told.sent(id.as_str()).is_some_and(|prev| {
                prev.matched.is_some() && self.rules().is_mention_blocked(&prev.sender)
            });
            if readable || stale_blocked || told.sent(id.as_str()).is_none() {
                told.resend(now.clone());
            }
            let mut notification = told.sent(id.as_str()).cloned().expect("kept above");
            // Sent again: after any read the rooms stream told of before.
            notification.seq = Some(self.book.stamp(room_id));
            notification.text = message_text(&notification);
            told.resend(notification.clone());
            self.notifications.send(notification).map_err(|_| {
                failed(
                    ErrorCode::Cancelled,
                    "nothing listens for the account's notifications",
                )
            })?;
            Ok(Replayed::Told)
        };
        match &cache {
            Some((cache, _handles)) => cache
                .with_current_event(id, publish)
                .await
                .map_err(|_| failed(ErrorCode::Internal, "could not check the cached event"))?,
            None => publish(None),
        }
    }

    /// Takes down what was told of an event that is owed nothing any more,
    /// and settles it only once a notifier acknowledged that: until then the
    /// push stays owed, and handed over again, takes it down again.
    async fn withdraw_confirmed(
        &self,
        room_id: &OwnedRoomId,
        id: &OwnedEventId,
        deadline: Instant,
    ) -> PushOutcome {
        let seq = self.take_down(Some(room_id.to_string()), Some(id.to_string()));
        let acked = self
            .pushes
            .until(deadline, || {
                self.pushes.acknowledged_by_anyone() && self.pushes.acked_clear(seq)
            })
            .await;
        if acked {
            settle(self, id);
            PushOutcome::Nothing
        } else if !self.pushes.acknowledged_by_anyone() {
            failed(
                ErrorCode::Cancelled,
                "nothing acknowledges the account's notifications",
            )
        } else {
            failed(
                ErrorCode::Timeout,
                "the withdrawal was not acknowledged in time",
            )
        }
    }

    /// What a push of a notification a notifier acknowledged comes to:
    /// nothing more, once the device's list of what was told, which a later
    /// run's clear goes by, holds it on disk; failed (to be handed over
    /// again) until then.
    async fn listed_on_disk(&self, id: &OwnedEventId, deadline: Instant) -> PushOutcome {
        let listed = self
            .pushes
            .posted
            .lock()
            .unwrap()
            .iter()
            .any(|p| p.event_id == *id);
        // Not listed: taken off as read or taken down, or never shown.
        if !listed {
            return PushOutcome::Nothing;
        }
        let count = self.pushes.posted_gen.load(Ordering::SeqCst);
        if !self.pushes.posted_saved(count) && self.pushes.load_posted().await {
            self.pushes.save_posted().await;
        }
        if self
            .pushes
            .until(deadline, || self.pushes.posted_saved(count))
            .await
        {
            PushOutcome::Nothing
        } else {
            failed(
                ErrorCode::Timeout,
                "the notification told was not written down in time",
            )
        }
    }

    /// Waits until a notifier acknowledged the notification of `id`.
    async fn acknowledged(&self, id: &OwnedEventId, deadline: Instant) -> PushOutcome {
        let acked = self
            .pushes
            .until(deadline, || {
                self.pushes.acknowledged_by_anyone() && self.pushes.acked_event(id.as_str())
            })
            .await;
        if !acked {
            return if !self.pushes.acknowledged_by_anyone() {
                failed(
                    ErrorCode::Cancelled,
                    "nothing acknowledges the account's notifications",
                )
            } else {
                failed(
                    ErrorCode::Timeout,
                    "the notification was not acknowledged in time",
                )
            };
        }
        // Done once a later run knows of it too: a count of zero that comes
        // after a restart must not close it while it is unread.
        let count = self.pushes.posted_gen.load(Ordering::SeqCst);
        if self
            .pushes
            .until(deadline, || self.pushes.posted_saved(count))
            .await
        {
            PushOutcome::Notified
        } else {
            failed(
                ErrorCode::Timeout,
                "the notification told was not written down in time",
            )
        }
    }

    /// Closes what was read, as a count of zero says everything was when
    /// the homeserver counted it. That count may come late: a notification
    /// told since, of a message still unread, stays, and with it its room's
    /// notification; what this device told in that room and is read now is
    /// taken out of it. The judgment is the homeserver's own receipts and
    /// order of events, fetched now.
    async fn clear(self: &Arc<Self>, deadline: Instant) -> PushOutcome {
        // After the pushes handed over before it, which it closes.
        let place = self.pushes.order.admit(None);
        if !place.turn(Some(deadline)).await {
            return failed(ErrorCode::Timeout, "the clear did not get its turn in time");
        }
        // What this device told and may show: told in this run or an
        // earlier one (a count can come late across a restart), and told
        // unread.
        // What an earlier run told, which a count that comes late across a
        // restart must not close while unread: asked again later if it
        // cannot be read now.
        if !self.pushes.load_posted().await {
            return failed(
                ErrorCode::Internal,
                "the notifications told could not be read",
            );
        }
        let mut shown: Vec<(OwnedRoomId, OwnedEventId)> = self.told.lock().unwrap().shown();
        let earlier: Vec<(OwnedRoomId, OwnedEventId)> = self
            .pushes
            .posted
            .lock()
            .unwrap()
            .iter()
            .map(|p| (p.room_id.clone(), p.event_id.clone()))
            .collect();
        let kept = self
            .pushes
            .kept_of(|_| true)
            .into_iter()
            .filter(|kept| kept.shown)
            .map(|kept| (kept.room_id, kept.event_id));
        for (room, id) in earlier.into_iter().chain(kept) {
            if !shown.iter().any(|(_, known)| *known == id) {
                shown.push((room, id));
            }
        }
        let unread = if shown.is_empty() {
            HashSet::new()
        } else {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match matrix_sdk::timeout::timeout(self.unread_of(&shown), remaining).await {
                Ok(unread) => unread,
                Err(_) => {
                    return failed(
                        ErrorCode::Timeout,
                        "what is still unread was not found in time",
                    );
                }
            }
        };
        let read: HashSet<OwnedEventId> = shown
            .iter()
            .filter(|(_, id)| !unread.contains(id))
            .map(|(_, id)| id.clone())
            .collect();
        let seqs = {
            let mut told = self.told.lock().unwrap();
            // Told meanwhile, by the sync: news, so its room stays too.
            let mut staying: BTreeSet<OwnedRoomId> = told
                .shown()
                .into_iter()
                .filter(|(_, id)| !read.contains(id))
                .map(|(room, _)| room)
                .collect();
            staying.extend(
                shown
                    .iter()
                    .filter(|(_, id)| unread.contains(id))
                    .map(|(room, _)| room.clone()),
            );
            told.retire(&read);
            self.pushes.forget_posted(&read);
            let mut seqs = vec![self.take_down_but(staying.iter().map(ToString::to_string))];
            for (room, id) in &shown {
                if read.contains(id) && staying.contains(room) {
                    seqs.push(self.take_down(Some(room.to_string()), Some(id.to_string())));
                }
            }
            seqs
        };
        let read: Vec<OwnedEventId> = read.into_iter().collect();
        self.pushes.forget_unread(&read).await;
        drop(place);
        let acked = self
            .pushes
            .until(deadline, || {
                self.pushes.acknowledged_by_anyone()
                    && seqs.iter().all(|seq| self.pushes.acked_clear(*seq))
            })
            .await;
        if acked {
            PushOutcome::Cleared
        } else if !self.pushes.acknowledged_by_anyone() {
            failed(
                ErrorCode::Cancelled,
                "nothing acknowledges the account's notifications",
            )
        } else {
            failed(ErrorCode::Timeout, "the clear was not acknowledged in time")
        }
    }

    /// Which of these events are still unread, as the homeserver has the
    /// account's receipts now. One that cannot be checked counts as unread:
    /// a clear never takes down what may be unread.
    async fn unread_of(&self, shown: &[(OwnedRoomId, OwnedEventId)]) -> HashSet<OwnedEventId> {
        self.checked(shown).await.unread
    }

    /// [`Self::unread_of`], and the rooms where not everything could be
    /// checked.
    async fn checked(&self, shown: &[(OwnedRoomId, OwnedEventId)]) -> Checked {
        let all = || Checked {
            unread: shown.iter().map(|(_, id)| id.clone()).collect(),
            unsure: shown.iter().map(|(room, _)| room.clone()).collect(),
        };
        // A browser keeps connections of its own.
        #[cfg(not(target_family = "wasm"))]
        crate::transport::fresh_for_push(&self.client);
        let Ok(client) = checking_client(self).await else {
            return all();
        };
        let mut requests: Vec<NotificationItemsRequest> = Vec::new();
        for (room_id, event_id) in shown {
            match requests.iter_mut().find(|r| r.room_id == *room_id) {
                Some(request) => request.event_ids.push(event_id.clone()),
                None => requests.push(NotificationItemsRequest {
                    room_id: room_id.clone(),
                    event_ids: vec![event_id.clone()],
                }),
            }
        }
        let fetched = match client.get_notifications(&requests).await {
            Ok(fetched) => fetched,
            Err(error) => {
                tracing::debug!(%error, "could not check what is still unread");
                return all();
            }
        };
        let mut unread = HashSet::new();
        let mut unsure = HashSet::new();
        for (room_id, event_id) in shown {
            let raw = match fetched.get(event_id) {
                Some(Ok(NotificationStatus::Event(item))) => match &item.raw_event {
                    RawNotificationEvent::Timeline(raw) => raw.clone(),
                    // Not answered yet: no receipt says so, and a count of
                    // zero does not on every homeserver.
                    RawNotificationEvent::Invite(_) => {
                        unread.insert(event_id.clone());
                        continue;
                    }
                },
                // Deleted, or its sender ignored: it shows no more. A
                // deletion is written down first; until it is, it counts
                // as unread, and is checked again.
                Some(Ok(NotificationStatus::EventRedacted)) => {
                    if !self
                        .search_deleted_seen(room_id.as_str(), [event_id.to_string()])
                        .await
                    {
                        unread.insert(event_id.clone());
                        unsure.insert(room_id.clone());
                    }
                    continue;
                }
                Some(Ok(NotificationStatus::EventFilteredOut)) => continue,
                _ => {
                    unread.insert(event_id.clone());
                    unsure.insert(room_id.clone());
                    continue;
                }
            };
            let Some(room) = room_of(self, &client, room_id) else {
                unread.insert(event_id.clone());
                unsure.insert(room_id.clone());
                continue;
            };
            let event = TimelineEvent::from_plaintext(raw);
            let fresh = client.get_room(room_id);
            // Not known: kept, as a clear never takes down what may be unread.
            match notification_judged(&room, &event, fresh.as_ref()).await {
                Judged::Read => {}
                Judged::Unread => {
                    unread.insert(event_id.clone());
                }
                Judged::Unknown => {
                    unread.insert(event_id.clone());
                    unsure.insert(room_id.clone());
                }
            }
        }
        Checked { unread, unsure }
    }

    /// Takes down what was told before and is read by now, for a push of an
    /// event: not every homeserver pushes the count after a read, and that
    /// push may be lost, so a phone whose app does not run also looks when
    /// another push wakes it, now and then.
    async fn tidy(&self) {
        {
            let mut tidied = self.pushes.tidied.lock().unwrap();
            if tidied.is_some_and(|at| at.elapsed() < TIDY_BETWEEN) {
                return;
            }
            *tidied = Some(Instant::now());
        }
        // A running sync takes down what is read by itself.
        if self.syncs_in_front() || !self.pushes.load_posted().await {
            return;
        }
        self.retire_read(Instant::now() + CHECK_BUDGET).await;
    }

    /// A count that is not zero: takes down what was read of what this
    /// device told, and nothing else. It holds up no other push, and asks
    /// the homeserver nothing where nothing is told.
    async fn take_down_read(&self, deadline: Instant) -> PushOutcome {
        if !self.pushes.load_posted().await {
            return failed(
                ErrorCode::Internal,
                "the notifications told could not be read",
            );
        }
        let deadline = deadline.min(Instant::now() + CHECK_BUDGET);
        let remaining = deadline.saturating_duration_since(Instant::now());
        // Within its own deadline, which the asking does not know.
        match matrix_sdk::timeout::timeout(self.retire_read(deadline), remaining).await {
            Ok(Some(true)) => PushOutcome::Cleared,
            Ok(None) => PushOutcome::Nothing,
            Ok(Some(false)) | Err(_) => failed(
                ErrorCode::Timeout,
                "what was read was not taken down in time",
            ),
        }
    }

    /// Takes down what this device told, in this run or an earlier one, and
    /// the account has read by now as the homeserver has its receipts. One
    /// small sync brings those; only a room where they changed since it was
    /// last checked is asked about, by its newest told, and for the rest
    /// where that is read. `None` when nothing was read, otherwise whether a
    /// notifier acknowledged the take-downs by `deadline`: until then they
    /// stay listed, for a later push. `Some(false)` too when the homeserver
    /// could not be asked.
    async fn retire_read(&self, deadline: Instant) -> Option<bool> {
        // By room, the newest told first.
        let mut told_of: Vec<(OwnedRoomId, Vec<Posted>)> = Vec::new();
        for p in self.pushes.posted.lock().unwrap().iter().rev() {
            if p.deleted {
                continue;
            }
            if let Some((_, listed)) = told_of.iter_mut().find(|(room, _)| *room == p.room_id) {
                listed.push(p.clone());
            } else if told_of.len() < ROOMS_CHECKED {
                told_of.push((p.room_id.clone(), vec![p.clone()]));
            }
        }
        if told_of.is_empty() {
            return None;
        }
        let rooms: Vec<&RoomId> = told_of.iter().map(|(room, _)| &**room).collect();
        let Some(receipts) = self.receipts_in(&rooms).await else {
            return Some(false);
        };
        let of = |room: &RoomId| {
            let receipts = receipts.get(room).into_iter().flatten();
            let ids: BTreeSet<_> = receipts.map(|(id, _)| id.clone()).collect();
            ids.into_iter().collect::<Vec<OwnedEventId>>()
        };
        told_of.retain(|(room, listed)| {
            let now = of(room);
            // Where it never read anything, it read none of these.
            !now.is_empty() && !listed.iter().any(|p| p.unread_by.as_ref() == Some(&now))
        });
        let mut read = Vec::new();
        let mut unsure = HashSet::new();
        for rest in [false, true] {
            let asked: Vec<(OwnedRoomId, OwnedEventId)> = told_of
                .iter()
                .filter(|(room, _)| !rest || read.iter().any(|(known, _)| known == room))
                .flat_map(|(_, listed)| if rest { &listed[1..] } else { &listed[..1] })
                .map(|p| (p.room_id.clone(), p.event_id.clone()))
                .collect();
            if asked.is_empty() {
                continue;
            }
            let checked = self.checked(&asked).await;
            unsure.extend(checked.unsure);
            read.extend(
                asked
                    .into_iter()
                    .filter(|(_, id)| !checked.unread.contains(id)),
            );
        }
        // A room where something was read is checked again until that is
        // taken down.
        let (found, unread): (Vec<_>, Vec<_>) = told_of
            .iter()
            .map(|(room, _)| room)
            .filter(|room| !unsure.contains(*room))
            .map(|room| (room.clone(), of(room)))
            .partition(|(room, _)| read.iter().any(|(known, _)| known == room));
        self.pushes.note_unread_by(unread.into_iter().collect());
        if read.is_empty() {
            return (!unsure.is_empty()).then_some(false);
        }
        let mut ids: HashSet<OwnedEventId> = read.iter().map(|(_, id)| id.clone()).collect();
        let seqs: Vec<u64> = {
            let mut told = self.told.lock().unwrap();
            // A room goes whole once all listed of it is read, as what is
            // told is listed first: its notification can show more messages
            // than are listed, all of them older. While the sync runs it
            // may tell of one this moment, so each goes by itself.
            let whole: HashSet<OwnedRoomId> = if self.syncs_in_front() {
                HashSet::new()
            } else {
                let posted = self.pushes.posted.lock().unwrap();
                read.iter()
                    .map(|(room, _)| room)
                    .filter(|room| {
                        posted
                            .iter()
                            .filter(|p| p.room_id == **room && !p.deleted)
                            .all(|p| ids.contains(&p.event_id))
                    })
                    .cloned()
                    .collect()
            };
            ids.extend(
                told.shown()
                    .into_iter()
                    .filter(|(room, _)| whole.contains(room))
                    .map(|(_, id)| id),
            );
            told.retire(&ids);
            let each = read
                .iter()
                .filter(|(room, _)| !whole.contains(room))
                .map(|(room, id)| (room, Some(id.to_string())));
            whole
                .iter()
                .map(|room| (room, None))
                .chain(each)
                .map(|(room, id)| self.take_down(Some(room.to_string()), id))
                .collect()
        };
        let acked = self
            .pushes
            .until(deadline, || {
                self.pushes.acknowledged_by_anyone()
                    && seqs.iter().all(|seq| self.pushes.acked_clear(*seq))
            })
            .await;
        if acked {
            self.pushes.forget_posted(&ids);
            self.pushes.note_unread_by(found.into_iter().collect());
            let ids: Vec<OwnedEventId> = ids.into_iter().collect();
            self.pushes.forget_unread(&ids).await;
        }
        Some(acked)
    }

    /// The rooms and events of what this device told and may still show, in
    /// this run or an earlier one.
    fn told_and_shown(&self) -> Vec<(OwnedRoomId, OwnedEventId)> {
        let mut shown = self.told.lock().unwrap().shown();
        for p in self.pushes.posted.lock().unwrap().iter() {
            if !p.deleted && !shown.iter().any(|(_, id)| *id == p.event_id) {
                shown.push((p.room_id.clone(), p.event_id.clone()));
            }
        }
        shown
    }

    /// The rooms of `told_and_shown`.
    fn rooms_told(&self) -> HashSet<OwnedRoomId> {
        let shown = self.told_and_shown();
        shown.into_iter().map(|(room, _)| room).collect()
    }

    /// Takes down what this device told of a room and the syncs applied
    /// have as read, each message by itself. A message the device does not
    /// hold (a push told it and no sync brought it yet, or the sync left a
    /// gap there) is read only where a receipt names it, or, when `ask`,
    /// where the homeserver's order of the messages says so.
    async fn retire_read_by_sync(&self, room_id: &RoomId, ask: bool) {
        let Some(room) = self.client.get_room(room_id) else {
            return;
        };
        let Some((cache, _handles)) = crate::util::room_event_cache(&room).await else {
            return;
        };
        let mut read = HashSet::new();
        let mut unplaced = Vec::new();
        {
            let _applied = self.client.hold_applied_sync().await;
            for (of, id) in self.told_and_shown() {
                if of != room_id {
                    continue;
                }
                let was_read = match cache.find_event(&id).await {
                    Ok(Some(event)) => held_notification_was_read(&room, &event).await,
                    _ => {
                        let named = notification_id_was_read(&room, &id, None, None, 0).await;
                        if !named {
                            unplaced.push((of, id.clone()));
                        }
                        named
                    }
                };
                if was_read {
                    read.insert(id);
                }
            }
            self.retire_each(room_id, &read);
        }
        if ask && !unplaced.is_empty() {
            let unread = self.unread_of(&unplaced).await;
            let found: HashSet<OwnedEventId> = unplaced
                .into_iter()
                .map(|(_, id)| id)
                .filter(|id| !unread.contains(id))
                .collect();
            self.retire_each(room_id, &found);
            read.extend(found);
        }
        let read: Vec<OwnedEventId> = read.into_iter().collect();
        self.pushes.forget_unread(&read).await;
    }

    /// Takes down what was told of these messages of a room, each by itself.
    fn retire_each(&self, room_id: &RoomId, read: &HashSet<OwnedEventId>) {
        if read.is_empty() {
            return;
        }
        let mut told = self.told.lock().unwrap();
        told.retire(read);
        for id in read {
            self.take_down(Some(room_id.to_string()), Some(id.to_string()));
        }
    }

    /// The account's receipts in these rooms, with when, as the homeserver
    /// has them now, by one request; `None` where it cannot say. The answer is read here
    /// and goes into no store.
    async fn receipts_in(
        &self,
        rooms: &[&RoomId],
    ) -> Option<HashMap<OwnedRoomId, Vec<(OwnedEventId, u64)>>> {
        // Synapse refuses a subscription that asks for no state at all.
        let subscription = assign!(http::request::RoomSubscription::default(), {
            required_state: vec![(StateEventType::RoomCreate, String::new())],
            timeline_limit: uint!(1),
        });
        let mut request = http::Request::new();
        request.conn_id = Some("dirac-receipts".to_owned());
        // Left out, it says that the user is online.
        request.set_presence = PresenceState::Offline;
        request.timeout = Some(Duration::ZERO);
        request.room_subscriptions = rooms
            .iter()
            .map(|room| ((*room).to_owned(), subscription.clone()))
            .collect();
        request.extensions.receipts = assign!(http::request::Receipts::default(), {
            enabled: Some(true),
            rooms: Some(vec![http::request::ExtensionRoomConfig::AllSubscribed]),
        });
        let answer = self
            .client
            .send(request)
            .with_request_config(RequestConfig::new().timeout(CHECK_BUDGET).disable_retry())
            .await;
        let answer = match answer {
            Ok(answer) => answer,
            Err(error) => {
                tracing::debug!(%error, "could not ask for the account's receipts");
                return None;
            }
        };
        let found = answer.extensions.receipts.rooms.iter().map(|(room, raw)| {
            let content = raw
                .get_field::<serde_json::Value>("content")
                .ok()
                .flatten()
                .unwrap_or_default();
            let receipts = super::elsewhere::own_receipts(&content, &self.user_id);
            (room.clone(), receipts)
        });
        Some(found.collect())
    }

    /// A push's event is read already: what its room showed before may be
    /// too, so `tidy` looks after this push, however lately it did.
    fn read_was_seen(&self) {
        *self.pushes.tidied.lock().unwrap() = None;
    }

    /// Where the user was in the room on another device lately, waits for
    /// the read of the event there, until `deadline`: a small sync of its
    /// own, which the homeserver answers as soon as a receipt comes; or for
    /// that device to say that it came in front of the user. Says whether
    /// either was so by then. Nowhere else does anything wait, and one that
    /// cannot be asked is told.
    async fn read_elsewhere_by(
        &self,
        room: &Room,
        event: &TimelineEvent,
        fresh: &Room,
        deadline: Instant,
    ) -> bool {
        let Some(event_id) = event.event_id() else {
            return false;
        };
        let room_id = room.room_id();
        let (there, said) = self
            .elsewhere
            .in_front_by(&fresh.client(), room_id, event_id)
            .await;
        tracing::debug!(target: "dirac::elsewhere", %room_id, %event_id, there, said, "pushed: what the account's data says");
        if there {
            return true;
        }
        let lately = match self.elsewhere.lately_by_receipts(fresh).await {
            _ if said => true,
            Some(lately) => lately,
            // None came: the user read nothing there yet, or reads there
            // this moment. Tuwunel's answer then has neither the receipt
            // that was replaced nor the new one.
            None => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                let rooms = [room.room_id()];
                let now = matrix_sdk::timeout::timeout(self.receipts_in(&rooms), remaining).await;
                match now.ok().flatten() {
                    Some(now) => match now.get(room.room_id()) {
                        Some(receipts) => self.elsewhere.lately_by(receipts).await,
                        None => false,
                    },
                    None => false,
                }
            }
        };
        tracing::debug!(target: "dirac::elsewhere", %room_id, %event_id, lately, "pushed: the user there lately");
        if !lately {
            return false;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        let waiting = async {
            let _turn = self.pushes.reading.lock().await;
            let built = async {
                fresh
                    .client()
                    .sliding_sync("dirac-read")?
                    .poll_timeout(READ_WAIT)
                    .network_timeout(READ_WAIT)
                    .with_receipt_extension(assign!(http::request::Receipts::default(), {
                        enabled: Some(true),
                        rooms: Some(vec![http::request::ExtensionRoomConfig::AllSubscribed]),
                    }))
                    .build()
                    .await
            };
            let sync = match built.await {
                Ok(sync) => sync,
                Err(error) => {
                    tracing::debug!(%error, "could not wait for a read elsewhere");
                    return false;
                }
            };
            // With the newest events, which place a receipt after this one.
            // Synapse refuses a subscription that asks for no state at all.
            sync.add_room_subscriptions(
                &[room.room_id()],
                Some(assign!(http::request::RoomSubscription::default(), {
                    required_state: vec![(StateEventType::RoomCreate, String::new())],
                    timeline_limit: uint!(16),
                })),
                true,
            );
            let updates = sync.sync();
            pin_mut!(updates);
            while let Some(update) = updates.next().await {
                if let Err(error) = update {
                    tracing::debug!(%error, "could not wait for a read elsewhere");
                    return false;
                }
                if notification_judged(room, event, Some(fresh)).await == Judged::Read {
                    return true;
                }
            }
            false
        };
        // Or the other device says that it came in front of the user there:
        // asked at once and at the deadline as well, for the fetch may have
        // taken most of the wait (a device under load).
        let client = fresh.client();
        let there = self
            .elsewhere
            .in_front_elsewhere_by(&client, room_id, event_id, deadline);
        let read = async {
            matrix_sdk::timeout::timeout(waiting, remaining)
                .await
                .unwrap_or(false)
        };
        let silent = {
            pin_mut!(read, there);
            tokio::select! {
                read_there = &mut read => read_there || there.await,
                said = &mut there => said || read.await,
            }
        };
        tracing::debug!(target: "dirac::elsewhere", %room_id, %event_id, silent, ?remaining, "pushed: waited for the other devices");
        silent
    }

    async fn fetch_pushed(
        self: &Arc<Self>,
        room_id: &OwnedRoomId,
        event_id: &OwnedEventId,
        place: &Place,
        deadline: Instant,
    ) -> Fetched {
        let read_by = Instant::now() + READ_WAIT;
        // Told by the sync, or an earlier push, while this one waited.
        if self.told.lock().unwrap().was_told(event_id) {
            return Fetched::Told;
        }
        let fresh = self.fetch_fresh(room_id, event_id).await;
        // Judged and told in the order the pushes of the room were handed
        // over: after those before it, which fetched at the same time.
        place.turn(None).await;
        let (raw, info, room, fresh, current) = match fresh {
            Fresh::Event {
                raw,
                info,
                room,
                fresh,
                current,
            } => (raw, info, room, fresh, current),
            Fresh::Redacted => {
                self.told.lock().unwrap().redacted.insert(event_id.clone());
                // What was told of its edits goes with it.
                self.withdraw_edits_of_deleted(room_id, event_id).await;
                if let Fetched::Failed(outcome) =
                    self.pushed_event_redacted(room_id, event_id).await
                {
                    return Fetched::Failed(outcome);
                }
                // An earlier run may have told it.
                return Fetched::Withdraw;
            }
            // From someone ignored, or refused (kept, the push would hold
            // its account's later ones): what an earlier run of the process
            // told of it goes. An invitation is told as one.
            Fresh::FilteredOut | Fresh::Refused => return Fetched::Withdraw,
            Fresh::Invite(raw) => return self.invitation(room_id, event_id, &raw).await,
            Fresh::Failed(outcome) => return Fetched::Failed(outcome),
        };
        let event = TimelineEvent::from_plaintext(raw.clone());
        // The small sync for this push brings the room's account data and
        // the account's receipts even when the normal sync is stopped.
        match notification_judged(&room, &event, fresh.as_ref()).await {
            Judged::Read => {
                self.read_was_seen();
                settle(self, event_id);
                return Fetched::Nothing;
            }
            Judged::Unread => {
                if let Some(fresh) = &fresh
                    && self.read_elsewhere_by(&room, &event, fresh, read_by).await
                {
                    self.read_was_seen();
                    settle(self, event_id);
                    return Fetched::Nothing;
                }
            }
            // Asked again with the push's next try.
            Judged::Unknown => {
                return Fetched::Failed(failed(
                    ErrorCode::Network,
                    "could not place the pushed event against the receipts",
                ));
            }
        }
        // The push rules as the small sync brought them: a mute made in
        // another app counts.
        let rules_from = fresh
            .as_ref()
            .map_or_else(|| self.client.clone(), Room::client);
        if raw.get_field::<String>("type").ok().flatten().as_deref() == Some(ENCRYPTED) {
            // Kept whether it is told now or not: read later, it may mention
            // the user; or a key that came meanwhile reads it now.
            let telling = match notice_unreadable_by(self, &room, &event, &rules_from).await {
                Some(notification) => {
                    tell_recorded(self, room_id, &event, notification, false).await
                }
                None => None,
            };
            let kept = Kept {
                room_id: room_id.clone(),
                event_id: event_id.clone(),
                shown: telling == Some(Telling::Sent),
                session_id: session_of(event.raw()),
            };
            self.pushes.keep_unread(kept.clone()).await;
            reread(self, &kept, Some(deadline)).await;
            let told = self.told.lock().unwrap().was_told(event_id);
            return fetched_of(telling, told);
        }
        match edit_of_deleted(self, room_id, &event).await {
            Ok(false) => {}
            Ok(true) => return Fetched::Withdraw,
            Err(outcome) => return Fetched::Failed(outcome),
        }
        let telling = match notice_by(
            self,
            &room,
            &event,
            info.as_deref(),
            &rules_from,
            Some(ForPush {
                current,
                deadline,
                lookups: self.pushes.lookups.of(event_id),
            }),
        )
        .await
        {
            Some(notification) => tell_recorded(self, room_id, &event, notification, true).await,
            None => None,
        };
        fetched_of(telling, false)
    }

    /// An event a sync brought whose key did not come with it, nor for a
    /// while after: told as unread, and read again once its key is here, as
    /// one a push brought is (`fetch_pushed`).
    pub(super) async fn tell_sealed(self: &Arc<Self>, room: &Room, event: &TimelineEvent) {
        let Some(event_id) = event.event_id().map(ToOwned::to_owned) else {
            return;
        };
        // By a push meanwhile, or found to tell nothing.
        let handled = {
            let told = self.told.lock().unwrap();
            told.was_told(&event_id)
                || told.settled.contains(&event_id)
                || told.judged.contains(&event_id)
                || told.redacted.contains(&event_id)
        };
        if handled {
            return;
        }
        let room_id = room.room_id().to_owned();
        let notification = notice_unreadable_by(self, room, event, &self.client).await;
        let telling = match notification {
            Some(notification) => tell_recorded(self, &room_id, event, notification, false).await,
            None => None,
        };
        if telling == Some(Telling::Removed) {
            return;
        }
        // Kept also when it is not told now: what it says may name the user.
        let kept = Kept {
            room_id,
            event_id,
            shown: telling == Some(Telling::Sent),
            session_id: session_of(event.raw()),
        };
        self.pushes.keep_unread(kept.clone()).await;
        // A key that came meanwhile woke nothing for it.
        let mut readable = self.readable_kept().await.into_iter();
        if readable.any(|k| k.event_id == kept.event_id) {
            reread(self, &kept, None).await;
        }
    }

    /// A room this device does not know at all: the homeserver says, once,
    /// whether the account may see the event there. Refused (not a room of
    /// the account, or the event gone), nothing is owed; otherwise the room
    /// is still to come with a sync, and the push is tried again.
    async fn unknown_room(&self, room_id: &OwnedRoomId, event_id: &OwnedEventId) -> Fresh {
        let request = matrix_sdk::ruma::api::client::room::get_room_event::v3::Request::new(
            room_id.clone(),
            event_id.clone(),
        );
        match self
            .client
            .send(request)
            .with_request_config(RequestConfig::short_retry())
            .await
        {
            Err(error) if crate::error::refused_with(error.as_client_api_error(), &[403, 404]) => {
                Fresh::Refused
            }
            _ => Fresh::Failed(failed(ErrorCode::NotFound, "the room is not known")),
        }
    }

    /// Fetches an event with the notification client, whose small sync
    /// also brings the room's newest events, its account data and the
    /// account's receipts there, as they are now on the homeserver.
    async fn fetch_fresh(&self, room_id: &OwnedRoomId, event_id: &OwnedEventId) -> Fresh {
        // A browser keeps connections of its own.
        #[cfg(not(target_family = "wasm"))]
        crate::transport::fresh_for_push(&self.client);
        let client = match notification_client(self).await {
            Ok(client) => client,
            Err(outcome) => return Fresh::Failed(outcome),
        };
        // Whether this fetch's own small sync brought the account's data as
        // the homeserver has it now: told by the SDK from within that sync,
        // never inferred from a room new to the client or another fetch's.
        let (fetched, account_data) = client
            .get_notification_noting_account_data(room_id, event_id)
            .await;
        let fetched = match fetched {
            Ok(NotificationStatus::Event(item)) => match item.raw_event {
                RawNotificationEvent::Timeline(raw) => Some((raw, item.encryption_info)),
                RawNotificationEvent::Invite(raw) => return Fresh::Invite(raw),
            },
            Ok(NotificationStatus::EventRedacted) => return Fresh::Redacted,
            Ok(NotificationStatus::EventFilteredOut) => return Fresh::FilteredOut,
            Ok(NotificationStatus::EventNotFound) => None,
            Err(error) => {
                tracing::debug!(%error, "the notification client did not fetch the event");
                None
            }
        };
        // Not among what the short sync brought (a room joined elsewhere
        // with many messages since), nor found through the room this device
        // knows: asked for by itself, in the room as the notification client
        // or this device knows it.
        let (raw, info) = match fetched {
            Some(fetched) => fetched,
            None => {
                let Some(room) = room_of(self, &client, room_id) else {
                    return self.unknown_room(room_id, event_id).await;
                };
                match room
                    .event(event_id, Some(RequestConfig::short_retry()))
                    .await
                {
                    Ok(event) if is_redacted(&event) => return Fresh::Redacted,
                    Ok(event) => {
                        let info = event.encryption_info().cloned();
                        (event.into_raw(), info)
                    }
                    Err(error) if refused(&error) => return Fresh::Refused,
                    Err(error) => {
                        tracing::debug!(%error, "could not fetch the pushed event");
                        return Fresh::Failed(failed(
                            ErrorCode::Network,
                            "could not fetch the pushed event",
                        ));
                    }
                }
            }
        };
        // Only the event asked for is told about.
        if raw
            .get_field::<OwnedEventId>("event_id")
            .ok()
            .flatten()
            .as_ref()
            != Some(event_id)
        {
            return Fresh::Failed(failed(ErrorCode::Internal, "another event came back"));
        }
        let Some(room) = room_of(self, &client, room_id) else {
            return Fresh::Failed(failed(ErrorCode::NotFound, "the room is not known"));
        };
        let fresh = client.get_room(room_id);
        let current = fresh.is_some() && account_data == AccountData::Current;
        if current && let Some(room) = &fresh {
            self.take_settings_from(&room.client()).await;
            if let Some(muted) = super::notifications::account_mutes(&room.client()).await {
                self.rules_follow_mutes(|_| muted);
            }
        }
        Fresh::Event {
            raw,
            info,
            room,
            fresh,
            current,
        }
    }

    /// Tells an invitation a push brought: while the account does not sync,
    /// nothing else would until it does (with the sync running, the
    /// account's invitations tell it). Not one from someone ignored, nor of
    /// a room the account is in by now.
    async fn invitation(
        &self,
        room_id: &OwnedRoomId,
        event_id: &OwnedEventId,
        raw: &Raw<StrippedRoomMemberEvent>,
    ) -> Fetched {
        if self.syncs_in_front() {
            return Fetched::Nothing;
        }
        if self
            .client
            .get_room(room_id)
            .is_some_and(|room| room.state() != RoomState::Invited)
        {
            return Fetched::Nothing;
        }
        let Ok(client) = notification_client(self).await else {
            return Fetched::Failed(failed(
                ErrorCode::Internal,
                "could not set up the notification client",
            ));
        };
        let Some(room) = client
            .get_room(room_id)
            .filter(|room| room.state() == RoomState::Invited)
        else {
            return Fetched::Nothing;
        };
        let Ok(Some(inviter)) = raw.get_field::<OwnedUserId>("sender") else {
            return Fetched::Failed(failed(
                ErrorCode::Internal,
                "an invitation without its sender",
            ));
        };
        if inviter == self.user_id || self.client.is_user_ignored(&inviter).await {
            return Fetched::Nothing;
        }
        let sender_name = match room.invite_details().await {
            Ok(details) => details
                .inviter
                .and_then(|member| member.display_name().map(str::to_owned)),
            Err(_) => None,
        };
        let room_name = match room.display_name().await {
            Ok(matrix_sdk::RoomDisplayName::Empty | matrix_sdk::RoomDisplayName::EmptyWas(_))
            | Err(_) => None,
            Ok(name) => Some(name.to_string()),
        };
        let mut content = serde_json::json!({ "membership": "invite" });
        if raw
            .get_field::<serde_json::Value>("content")
            .ok()
            .flatten()
            .is_some_and(|c| c["is_direct"] == true)
        {
            content["is_direct"] = true.into();
        }
        let notification = Notification {
            room_id: room_id.to_string(),
            event_id: event_id.to_string(),
            sender: inviter.to_string(),
            sender_name,
            event_type: "m.room.member".to_owned(),
            content,
            sound: false,
            highlight: false,
            matched: None,
            ts: raw.get_field::<u64>("origin_server_ts").ok().flatten(),
            shield: None,
            seq: None,
            room_name,
            text: String::new(),
        };
        {
            let mut invites = self.pushes.invites.lock().unwrap();
            invites.retain(|kept| kept.event_id != notification.event_id);
            invites.push_back(notification.clone());
            if invites.len() > INVITES_KEPT {
                invites.pop_front();
            }
        }
        let telling = super::notifications::tell(self, notification, true);
        let told = self.told.lock().unwrap().was_told(event_id);
        fetched_of(Some(telling), told)
    }

    /// An invitation a push told and no notifier acknowledged, told again
    /// while the account is still invited and the inviter not ignored.
    async fn invitation_again(&self, id: &OwnedEventId) -> Option<Result<Replayed, PushOutcome>> {
        let kept = self
            .pushes
            .invites
            .lock()
            .unwrap()
            .iter()
            .find(|kept| kept.event_id == id.as_str())
            .cloned()?;
        let room_id = OwnedRoomId::try_from(kept.room_id.as_str()).ok()?;
        let inviter = OwnedUserId::try_from(kept.sender.as_str()).ok()?;
        let answered = self
            .client
            .get_room(&room_id)
            .is_some_and(|room| room.state() != RoomState::Invited);
        if answered || self.client.is_user_ignored(&inviter).await {
            settle(self, id);
            return Some(Ok(Replayed::Nothing));
        }
        Some(match super::notifications::tell_again(self, kept) {
            Telling::Sent => Ok(Replayed::Told),
            Telling::Nobody => Err(failed(
                ErrorCode::Cancelled,
                "nothing listens for the account's notifications",
            )),
            Telling::Already | Telling::Removed => Ok(Replayed::Nothing),
        })
    }

    /// Takes down what was told of a deleted event, and of the edits of it,
    /// whichever run told it: those listed again and again, until a notifier
    /// acknowledges it (`withdrawn_task`); the event, not listed, once.
    /// Where none acknowledges (the desktop app, a browser), whose
    /// notifications do not outlive it: each once, now.
    pub(super) async fn withdraw_deleted(&self, room_id: &RoomId, id: &EventId) {
        let listed = self.pushes.note_deleted(room_id, id, true).await;
        let mut gone = Vec::new();
        if !listed {
            gone.push(id.to_owned());
        }
        if !self.pushes.acknowledged_by_anyone() {
            let owed = self.pushes.owed_withdrawals().into_iter();
            gone.extend(
                owed.filter(|p| (listed && p.event_id == id) || p.edits.as_deref() == Some(id))
                    .map(|p| p.event_id),
            );
        }
        for id in gone {
            self.send_take_down(Some(room_id.to_string()), Some(id.to_string()));
        }
    }

    /// `withdraw_deleted` for the edits of a deleted event, which a push
    /// takes down itself (`withdraw_confirmed`).
    async fn withdraw_edits_of_deleted(&self, room_id: &RoomId, id: &EventId) {
        self.pushes.note_deleted(room_id, id, false).await;
    }

    /// Takes down notifications: of an event, of a room, or with neither,
    /// all of the account's. Returns the value's `seq`.
    pub(super) fn take_down(&self, room_id: Option<String>, event_id: Option<String>) -> u64 {
        if let Some(id) = event_id
            .as_deref()
            .and_then(|id| OwnedEventId::try_from(id).ok())
        {
            self.pushes.forget_posted(&HashSet::from([id]));
        }
        self.send_take_down(room_id, event_id)
    }

    /// `take_down`, the list of what was told left as it is.
    fn send_take_down(&self, room_id: Option<String>, event_id: Option<String>) -> u64 {
        let seq = self.pushes.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let through = event_id.is_none().then(|| self.book.stamped());
        let _ = self.pushes.read_elsewhere.send(ReadElsewhere {
            room_id,
            event_id,
            unread_rooms: Vec::new(),
            through,
            seq,
        });
        seq
    }

    /// Takes down every notification of the account but those of the rooms
    /// `staying`, and of what is told from here on: called with `told`
    /// locked, under which `staying` was decided. Returns the value's `seq`.
    fn take_down_but(&self, staying: impl Iterator<Item = String>) -> u64 {
        let seq = self.pushes.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.pushes.read_elsewhere.send(ReadElsewhere {
            room_id: None,
            event_id: None,
            unread_rooms: staying.collect(),
            through: Some(self.book.stamped()),
            seq,
        });
        seq
    }

    pub(super) async fn read_elsewhere_stream(
        &self,
        emitter: &Emitter,
    ) -> crate::error::Result<()> {
        // Listened to before the first value goes out: nothing is missed.
        let mut feed = self.pushes.read_elsewhere.subscribe();
        emitter.snap(&None::<ReadElsewhere>);
        loop {
            match feed.recv().await {
                Ok(read) => emitter.snap(&Some(read)),
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return Ok(()),
            }
        }
    }
}

/// Whether a pushed event is an edit of a message deleted, the homeserver
/// asked where this device holds no copy (`edited_deleted`). `Err` when it
/// cannot say: the push is tried again, never told from the edit alone.
async fn edit_of_deleted(
    active: &Active,
    room_id: &RoomId,
    event: &TimelineEvent,
) -> std::result::Result<bool, PushOutcome> {
    let content = event
        .raw()
        .get_field::<serde_json::Value>("content")
        .ok()
        .flatten();
    let Some(target) = content.as_ref().and_then(super::unread::edited) else {
        return Ok(false);
    };
    super::notifications::edited_deleted(active, room_id, &target, true)
        .await
        .map_err(|()| {
            failed(
                ErrorCode::Network,
                "could not learn whether the edited message was deleted",
            )
        })
}

fn fetched_of(telling: Option<Telling>, told: bool) -> Fetched {
    match telling {
        Some(Telling::Sent) => Fetched::Told,
        Some(Telling::Nobody) => Fetched::Failed(failed(
            ErrorCode::Cancelled,
            "nothing listens for the account's notifications",
        )),
        Some(Telling::Removed) => Fetched::Withdraw,
        _ if told => Fetched::Told,
        _ => Fetched::Nothing,
    }
}

/// The client that fetches pushed events, made for the first, used by
/// every push at once.
async fn notification_client(active: &Active) -> Result<Arc<NotificationClient>, PushOutcome> {
    let made = active
        .pushes
        .client
        .get_or_try_init(|| async {
            let setup = NotificationProcessSetup::SingleProcess {
                sync_service: active.sync.clone(),
            };
            let client = NotificationClient::new(active.client.clone(), setup).await?;
            let timeouts = NotificationClientTimeouts {
                decryption_deadline: KEY_PATIENCE,
                // Asked for twice in that time, as the client does at least.
                encryption_sync_poll_timeout: KEY_PATIENCE / 2,
                ..client.timeouts().to_owned()
            };
            // This device's rules decide, not the homeserver's.
            Ok::<_, matrix_sdk_ui::notification_client::Error>(Arc::new(
                client.with_push_rules_filter(false).with_timeouts(timeouts),
            ))
        })
        .await;
    made_client(made)
}

/// The client that checks what was read of what this device told: apart from
/// the one that fetches pushed events, whose requests go one at a time, so
/// that a check the homeserver leaves unanswered never holds up a message.
/// It needs no room key: whether an event was read does not depend on what
/// it says.
async fn checking_client(active: &Active) -> Result<Arc<NotificationClient>, PushOutcome> {
    let made = active
        .pushes
        .checking
        .get_or_try_init(|| async {
            let setup = NotificationProcessSetup::SingleProcess {
                sync_service: active.sync.clone(),
            };
            let client = NotificationClient::new(active.client.clone(), setup).await?;
            Ok::<_, matrix_sdk_ui::notification_client::Error>(Arc::new(
                client
                    .with_push_rules_filter(false)
                    .with_connection_id("dirac-check")
                    .without_encryption_sync(),
            ))
        })
        .await;
    made_client(made)
}

fn made_client(
    made: Result<&Arc<NotificationClient>, matrix_sdk_ui::notification_client::Error>,
) -> Result<Arc<NotificationClient>, PushOutcome> {
    match made {
        Ok(client) => Ok(client.clone()),
        Err(error) => {
            tracing::warn!("could not set up the notification client");
            tracing::debug!(%error, "the notification client");
            Err(failed(
                ErrorCode::Internal,
                "could not set up the notification client",
            ))
        }
    }
}

/// The room of a pushed event: as this device knows it when it is in it,
/// else as the notification client found it (joined on another device).
fn room_of(active: &Active, client: &NotificationClient, room_id: &OwnedRoomId) -> Option<Room> {
    let known = active.client.get_room(room_id);
    if known
        .as_ref()
        .is_some_and(|r| r.state() == RoomState::Joined)
    {
        return known;
    }
    client
        .get_room(room_id)
        .filter(|r| r.state() == RoomState::Joined)
        .or(known)
}

/// Fetches a kept event again and tells what it says now, or takes down
/// what was told of it. `Later` also while its room is not known here yet.
/// Fetched as a push fetches (`fetch_fresh`): the receipts and push rules are those
/// the homeserver has now, also while the normal sync is stopped.
async fn read_again(active: &Arc<Active>, kept: &Kept, by: Option<Instant>) -> Reread {
    if active.client.get_room(&kept.room_id).is_none() {
        return Reread::Later;
    }
    // Fetched again, never decrypted from what was kept: what the event is
    // now (redacted, say) decides.
    // The lookup of a blocked sender's setting ends within the same time,
    // and never past the deadline of the push that reads it.
    let patient = Instant::now() + REFETCH_PATIENCE;
    let fetched_by = by.map_or(patient, |by| by.min(patient));
    let fetch = active.fetch_fresh(&kept.room_id, &kept.event_id);
    let fetched =
        matrix_sdk::timeout::timeout(fetch, fetched_by.saturating_duration_since(Instant::now()))
            .await;
    let take_down = || {
        if settle(active, &kept.event_id) || kept.shown {
            active.take_down(
                Some(kept.room_id.to_string()),
                Some(kept.event_id.to_string()),
            );
        }
        Reread::Settled
    };
    let (event, info, room, fresh, current) = match fetched {
        Ok(Fresh::Event {
            raw,
            info,
            room,
            fresh,
            current,
        }) => (
            TimelineEvent::from_plaintext(raw),
            info,
            room,
            fresh,
            current,
        ),
        // Taken back meanwhile, its sender ignored, or gone: nothing is
        // told of it, whatever its key. A deletion is written down first,
        // or the event is tried again later.
        Ok(Fresh::Redacted) => {
            if !active
                .search_deleted_seen(kept.room_id.as_str(), [kept.event_id.to_string()])
                .await
            {
                return Reread::Later;
            }
            return take_down();
        }
        Ok(Fresh::FilteredOut | Fresh::Refused) => return take_down(),
        Ok(Fresh::Invite(_)) => return Reread::Settled,
        Ok(Fresh::Failed(_)) | Err(_) => return Reread::Later,
    };
    match notification_judged(&room, &event, fresh.as_ref()).await {
        Judged::Read => return take_down(),
        Judged::Unread => {}
        // Tried again with the next key or push.
        Judged::Unknown => return Reread::Later,
    }
    if event
        .raw()
        .get_field::<String>("type")
        .ok()
        .flatten()
        .as_deref()
        == Some(ENCRYPTED)
    {
        return Reread::Unreadable;
    }
    match edit_of_deleted(active, &kept.room_id, &event).await {
        Ok(false) => {}
        Ok(true) => return take_down(),
        Err(_) => return Reread::Later,
    }
    let rules_from = fresh
        .as_ref()
        .map_or_else(|| active.client.clone(), Room::client);
    match notice_by(
        active,
        &room,
        &event,
        info.as_deref(),
        &rules_from,
        Some(ForPush {
            current,
            deadline: fetched_by,
            lookups: active.pushes.lookups.of(&kept.event_id),
        }),
    )
    .await
    {
        Some(notification) => {
            // Told without its content in this run, it is told again only
            // once a notifier took that: an acknowledgment names the event
            // alone, and the next one is to be of what it says.
            let id = kept.event_id.as_str();
            let pushes = &active.pushes;
            if active.told.lock().unwrap().was_told(&kept.event_id)
                && pushes.acknowledged_by_anyone()
            {
                pushes
                    .until(Instant::now() + RETOLD_PATIENCE, || pushes.acked_event(id))
                    .await;
            }
            let acked = pushes.acked.lock().unwrap().0.remove(&id.to_owned());
            let telling = tell_recorded(active, &kept.room_id, &event, notification, true).await;
            if acked && telling != Some(Telling::Sent) {
                pushes.acked.lock().unwrap().0.insert(id.to_owned());
                pushes.wake();
            }
            match telling {
                // Deleted meanwhile.
                Some(Telling::Removed) => take_down(),
                Some(Telling::Nobody) => Reread::Later,
                Some(Telling::Sent) => Reread::Told,
                // With what it says, by the sync or before; acknowledged,
                // or to be told again as a push's retry is.
                Some(Telling::Already) => {
                    if acked || !pushes.acknowledged_by_anyone() {
                        return Reread::Settled;
                    }
                    let patient = Instant::now() + REFETCH_PATIENCE;
                    let by = by.map_or(patient, |by| by.min(patient));
                    match active.replay(&kept.event_id, &kept.room_id, by).await {
                        Ok(Replayed::Told) => Reread::Told,
                        Ok(Replayed::Nothing) => Reread::Settled,
                        Ok(Replayed::Withdraw) => take_down(),
                        Err(_) => Reread::Later,
                    }
                }
                // Read by what the syncs brought meanwhile.
                None => take_down(),
            }
        }
        None => take_down(),
    }
}

/// Reads a kept event again, one reading of it at a time, and keeps it no
/// more once nothing is owed for it: what it says told and acknowledged
/// (where a notifier acknowledges), or nothing left to tell.
/// Within `by` too, the deadline of the push that reads it, if one does.
async fn reread(active: &Arc<Active>, kept: &Kept, by: Option<Instant>) {
    /// The event's place among those being read.
    struct Reading<'a>(&'a Pushes, &'a OwnedEventId);
    impl Drop for Reading<'_> {
        fn drop(&mut self) {
            self.0.rereading.lock().unwrap().remove(self.1);
            self.0.wake();
        }
    }
    let pushes = &active.pushes;
    let id = &kept.event_id;
    let patient = Instant::now() + REFETCH_PATIENCE;
    if !pushes
        .until(by.map_or(patient, |by| by.min(patient)), || {
            pushes.rereading.lock().unwrap().insert(id.clone())
        })
        .await
    {
        return;
    }
    let _reading = Reading(pushes, id);
    // As it is now: settled meanwhile, or told.
    let Some(kept) = pushes.kept(id) else {
        return;
    };
    let settled = match read_again(active, &kept, by).await {
        Reread::Settled => true,
        Reread::Told => {
            !pushes.acknowledged_by_anyone()
                || pushes
                    .until(Instant::now() + RETOLD_PATIENCE, || {
                        pushes.acked_event(id.as_str())
                    })
                    .await
        }
        Reread::Unreadable => {
            // With its key here, only another key can read it.
            if let Some(session) = &kept.session_id
                && matches!(
                    active
                        .client
                        .encryption()
                        .has_room_key(&kept.room_id, session)
                        .await,
                    Ok(true)
                )
            {
                pushes.unreadable.lock().unwrap().insert(id.clone());
            }
            false
        }
        Reread::Later => false,
    };
    if settled {
        pushes.forget_unread(std::slice::from_ref(id)).await;
    }
}

/// Tells a notification a push or a late key produced: on the device's list
/// first, then under the syncs applied, unless they read the event by now
/// (None), or the event or the message an edit edits was deleted
/// (`Telling::Removed`).
async fn tell_recorded(
    active: &Active,
    room_id: &OwnedRoomId,
    event: &TimelineEvent,
    notification: Notification,
    readable: bool,
) -> Option<Telling> {
    let Some(id) = event.event_id().map(ToOwned::to_owned) else {
        return Some(tell(active, notification, readable));
    };
    let listed = active
        .pushes
        .posted
        .lock()
        .unwrap()
        .iter()
        .any(|p| p.event_id == id);
    active
        .pushes
        .record_posted(
            room_id.clone(),
            id.clone(),
            super::unread::edited(&notification.content),
        )
        .await;
    let _applied = active.client.hold_applied_sync().await;
    let main = active.client.get_room(room_id);
    if let Some(main) = &main
        && held_notification_was_read(main, event).await
    {
        if !listed {
            active.pushes.forget_posted(&HashSet::from([id]));
        }
        return None;
    }
    Some(tell_unless_deleted(active, main.as_ref(), notification, readable).await)
}

/// Keeps the list of notifications told on the device: takes in what an
/// earlier run listed, then writes it whenever it changes, for as long as
/// the account runs.
#[cfg(not(test))]
const POSTED_TASK_RETRY: Duration = Duration::from_secs(5);
#[cfg(test)]
const POSTED_TASK_RETRY: Duration = Duration::from_millis(40);

pub(super) async fn posted_task(active: Arc<Active>) {
    while !active.pushes.load_posted().await {
        matrix_sdk::sleep::sleep(POSTED_TASK_RETRY).await;
    }
    loop {
        if !active.pushes.save_posted().await {
            matrix_sdk::sleep::sleep(POSTED_TASK_RETRY).await;
            continue;
        }
        active.pushes.posted_changed.notified().await;
    }
}

/// How long a notifier has to acknowledge the take-down of a deleted
/// event; and the longest wait before it is taken down again.
const WITHDRAWN_PATIENCE: Duration = if cfg!(test) {
    Duration::from_millis(100)
} else {
    Duration::from_secs(30)
};
const WITHDRAWN_BACKOFF_MIN: Duration = if cfg!(test) {
    Duration::from_millis(80)
} else {
    Duration::from_secs(5)
};
const WITHDRAWN_BACKOFF_MAX: Duration = Duration::from_secs(300);

/// Takes down what was told of the events deleted since (`withdraw_deleted`),
/// again and again, until a notifier acknowledges it, and then takes them
/// off the list; also what an earlier run owed, once a notifier listens.
/// For as long as the account runs.
pub(super) async fn withdrawn_task(active: Arc<Active>) {
    while !active.pushes.load_posted().await {
        matrix_sdk::sleep::sleep(POSTED_TASK_RETRY).await;
    }
    let mut backoff = WITHDRAWN_BACKOFF_MIN;
    loop {
        let withdrawn = active.pushes.withdrawn.notified();
        tokio::pin!(withdrawn);
        withdrawn.as_mut().enable();
        let owed = active.pushes.owed_withdrawals();
        if owed.is_empty() {
            withdrawn.await;
            continue;
        }
        // Nothing listens: once something does, which in this run of the
        // process may never be; a later run takes them in.
        let far = Instant::now() + Duration::from_secs(3600);
        if !active
            .pushes
            .until(far, || active.pushes.acknowledged_by_anyone())
            .await
        {
            continue;
        }
        let sent: Vec<(OwnedEventId, u64)> = owed
            .into_iter()
            .map(|p| {
                let seq = active
                    .send_take_down(Some(p.room_id.to_string()), Some(p.event_id.to_string()));
                (p.event_id, seq)
            })
            .collect();
        let deadline = Instant::now() + WITHDRAWN_PATIENCE;
        active
            .pushes
            .until(deadline, || {
                sent.iter().all(|(_, seq)| active.pushes.acked_clear(*seq))
            })
            .await;
        let done: HashSet<OwnedEventId> = sent
            .iter()
            .filter(|(_, seq)| active.pushes.acked_clear(*seq))
            .map(|(id, _)| id.clone())
            .collect();
        let all = done.len() == sent.len();
        active.pushes.forget_posted(&done);
        if all {
            backoff = WITHDRAWN_BACKOFF_MIN;
        } else {
            // Or at once for one deleted meanwhile.
            tokio::select! {
                () = matrix_sdk::sleep::sleep(backoff) => {}
                () = withdrawn => {}
            }
            backoff = (backoff * 2).min(WITHDRAWN_BACKOFF_MAX);
        }
    }
}

/// Takes down what was told of messages a sync brings as read
/// (`Active::retire_read_by_sync`), for as long as the account runs. The
/// room list cannot say it where the message and its read come at once, as
/// after a pause: the room was read before, and is read after.
pub(super) async fn read_by_sync_task(
    active: Arc<Active>,
    mut updates: broadcast::Receiver<RoomUpdates>,
) {
    let me = active.user_id.to_string();
    loop {
        // The rooms a sync brought something of, and whether a receipt of
        // the account's own is in it: only then is the homeserver asked.
        let mut rooms: HashMap<OwnedRoomId, bool> = match updates.recv().await {
            Ok(update) => update
                .joined
                .into_iter()
                .map(|(room_id, update)| {
                    let own = |event: &Raw<_>| event.json().get().contains(&me);
                    (room_id, update.ephemeral.iter().any(own))
                })
                .collect(),
            Err(RecvError::Lagged(_)) => {
                let told = active.rooms_told().into_iter();
                told.map(|room_id| (room_id, true)).collect()
            }
            Err(RecvError::Closed) => return,
        };
        let told = active.rooms_told();
        rooms.retain(|room_id, _| told.contains(room_id));
        if rooms.is_empty() {
            continue;
        }
        super::ledger::syncs_settled(&active.client).await;
        for (room_id, ask) in rooms {
            active.retire_read_by_sync(&room_id, ask).await;
        }
    }
}

/// Between two questions to the search index that could not answer about
/// what the list taken in holds; the longest wait between two.
const POSTED_CHECK_RETRY: Duration = Duration::from_millis(if cfg!(test) { 5 } else { 10_000 });
const POSTED_CHECK_RETRY_MAX: Duration = if cfg!(test) {
    Duration::from_millis(50)
} else {
    Duration::from_secs(60)
};

/// Once the list of what was told is taken in, takes what it lists of
/// events the device knows deleted, or of edits of them, as owed a
/// take-down: a deletion learned in a run that stopped before it wrote it
/// down, or before the list could be read, is not lost. Asked of the search
/// index, again while it cannot answer, for as long as the account runs:
/// an index that cannot answer (a page lost at a stop, a device offline)
/// may learn the deletion only much later.
pub(super) async fn posted_deletions_task(active: Arc<Active>) {
    while !active.pushes.load_posted().await {
        matrix_sdk::sleep::sleep(Duration::from_secs(5)).await;
    }
    let mut rooms: std::collections::BTreeMap<OwnedRoomId, Vec<String>> = Default::default();
    for p in active
        .pushes
        .posted
        .lock()
        .unwrap()
        .iter()
        .filter(|p| !p.deleted)
    {
        let ids = rooms.entry(p.room_id.clone()).or_default();
        ids.push(p.event_id.to_string());
        if let Some(edits) = &p.edits {
            ids.push(edits.to_string());
        }
    }
    let mut wait = POSTED_CHECK_RETRY;
    while !rooms.is_empty() {
        let mut answered = Vec::new();
        for (room_id, ids) in &rooms {
            let known = match active.client.get_room(room_id) {
                Some(room) => {
                    super::search::known_redacted(&active.search, &room, ids.clone()).await
                }
                None => {
                    active
                        .search_known_redacted(room_id.as_str(), ids.clone())
                        .await
                }
            };
            if let Some(gone) = known {
                for id in gone {
                    if let Ok(id) = OwnedEventId::try_from(id) {
                        active.pushes.mark_deleted(room_id, &id, true);
                    }
                }
                answered.push(room_id.clone());
            }
        }
        for room_id in answered {
            rooms.remove(&room_id);
        }
        // What was taken off the list since, or marked deleted, is not
        // asked again.
        {
            let posted = active.pushes.posted.lock().unwrap();
            rooms.retain(|room_id, ids| {
                ids.retain(|id| {
                    posted.iter().any(|p| {
                        !p.deleted
                            && &p.room_id == room_id
                            && (p.event_id.as_str() == id
                                || p.edits.as_ref().is_some_and(|e| e.as_str() == id))
                    })
                });
                !ids.is_empty()
            });
        }
        if rooms.is_empty() {
            break;
        }
        matrix_sdk::sleep::sleep(wait).await;
        wait = (wait * 2).min(POSTED_CHECK_RETRY_MAX);
    }
}

/// Reads the events told unread once a key of their room arrives, and
/// tells what they say, or takes the notification down; for as long as the
/// account runs. What an earlier run kept is taken in, and tried first where
/// its key is here, and all of it when the account syncs (the app opened).
pub(super) async fn unread_task(active: Arc<Active>) {
    let Some(keys) = active.client.encryption().room_keys_received_stream().await else {
        return;
    };
    pin_mut!(keys);
    // After listening: a key that arrives meanwhile is not missed.
    active.pushes.load_unread().await;
    let readable = active.readable_kept().await;
    if !readable.is_empty() {
        matrix_sdk::sleep::sleep(RETRY_AFTER_START).await;
        retry(&active, readable).await;
    }
    let mut state = active.front_sync();
    let mut running = state.get();
    // Those without a key wait a while for one each: once in a run.
    let mut tried_all = false;
    loop {
        if running {
            running = false;
            let pending = if tried_all {
                active.readable_kept().await
            } else {
                active.pushes.kept_of(|_| true)
            };
            tried_all = true;
            retry(&active, pending).await;
        }
        tokio::select! {
            received = keys.next() => {
                let Some(received) = received else {
                    return;
                };
                let rooms: Option<Vec<OwnedRoomId>> = received
                    .ok()
                    .map(|keys| keys.iter().map(|key| key.room_id.clone()).collect());
                // Missed keys could be of any room.
                let pending = active
                    .pushes
                    .kept_of(|room| rooms.as_ref().is_none_or(|rooms| rooms.contains(room)));
                {
                    let mut unreadable = active.pushes.unreadable.lock().unwrap();
                    for kept in &pending {
                        unreadable.remove(&kept.event_id);
                    }
                }
                retry(&active, pending).await;
            }
            now = state.changed() => match now {
                Some(now) => running = now,
                None => return,
            },
        }
    }
}

async fn retry(active: &Arc<Active>, pending: Vec<Kept>) {
    for kept in pending {
        active.pushes.order.quiet(RETRY_YIELD).await;
        reread(active, &kept, None).await;
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::notifications::{MessageLevel, UnreadRules};
    use matrix_sdk::{
        ruma::{event_id, room_id, serde::Raw},
        sync::{JoinedRoomUpdate, RoomUpdates},
    };
    use serde_json::json;

    use super::*;

    /// A retry of `id` while a notifier listens: the take-down it sends is
    /// acknowledged, and only then may the retry end. Returns its outcome
    /// and the take-down.
    async fn retried_with_notifier(
        active: &Arc<Active>,
        clears: &mut tokio::sync::broadcast::Receiver<ReadElsewhere>,
        room_id: &matrix_sdk::ruma::RoomId,
        id: &OwnedEventId,
    ) -> (Option<PushOutcome>, ReadElsewhere) {
        let retry = {
            let active = active.clone();
            let id = id.clone();
            let room_id = room_id.to_owned();
            tokio::spawn(async move {
                active
                    .told_already(
                        &id,
                        &room_id,
                        &active.pushes.order.admit(None),
                        Instant::now() + Duration::from_secs(10),
                    )
                    .await
            })
        };
        let clear = clears.recv().await.expect("the take-down went out");
        assert!(
            !retry.is_finished(),
            "done before the take-down was confirmed"
        );
        active.pushes.ack(AckParams {
            event_ids: Vec::new(),
            read_elsewhere: vec![clear.seq],
        });
        (retry.await.unwrap(), clear)
    }

    /// A push given time enough, with nobody to confirm what it takes down:
    /// it sends the take-down, and is still waiting for its confirmation
    /// afterwards, so the push stays owed. It is let go then. Returns the
    /// take-down.
    async fn owed_after_take_down(
        clears: &mut tokio::sync::broadcast::Receiver<ReadElsewhere>,
        push: impl Future<Output = ()> + Send + 'static,
    ) -> ReadElsewhere {
        let pushing = tokio::spawn(push);
        let clear = tokio::time::timeout(Duration::from_secs(30), clears.recv())
            .await
            .expect("the take-down went out")
            .expect("the take-down went out");
        assert!(
            !pushing.is_finished(),
            "settled with nobody to confirm the take-down"
        );
        pushing.abort();
        let _ = pushing.await;
        clear
    }

    /// A deletion the notification client found is not lost with its push:
    /// if it cannot be written down, the push fails and comes again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_push_whose_deletion_cannot_be_written_down_fails() {
        let room_id = room_id!("!push:example.org");
        let event_id = event_id!("$deleted");
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        active
            .search
            .failing_record
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(matches!(
            active.pushed_event_redacted(room_id, event_id).await,
            Fetched::Failed(PushOutcome::Failed(_))
        ));
        active
            .search
            .failing_record
            .store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(matches!(
            active.pushed_event_redacted(room_id, event_id).await,
            Fetched::Withdraw
        ));
        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A notification told before the process stopped, never acknowledged:
    /// its push comes again into a run that knows nothing of it, and finds
    /// the event refused. What may stand on the phone goes, and only once a
    /// notifier confirmed that is nothing owed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_push_takes_down_what_an_earlier_run_told() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|request| {
            (request.method == "GET" && request.path.contains("/event/")).then(|| {
                (
                    403,
                    json!({ "errcode": "M_FORBIDDEN", "error": "not in the room" }),
                )
            })
        })
        .await;
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let push = Push {
            tag: "tag".to_owned(),
            room_id: Some("!left:example.org".to_owned()),
            event_id: Some("$told-before".to_owned()),
            unread: None,
            high_priority: false,
        };
        let clear = owed_after_take_down(&mut clears, {
            let (active, push) = (active.clone(), push.clone());
            async move {
                active
                    .handle_push(&push, Instant::now() + Duration::from_secs(60))
                    .await;
            }
        })
        .await;
        assert_eq!(clear.event_id.as_deref(), Some("$told-before"));
        assert_eq!(clear.room_id.as_deref(), Some("!left:example.org"));

        let _notifier = active.pushes.acknowledger();
        let retry = {
            let active = active.clone();
            let push = push.clone();
            tokio::spawn(async move {
                active
                    .handle_push(&push, Instant::now() + Duration::from_secs(20))
                    .await
            })
        };
        let clear = clears.recv().await.expect("the take-down went out again");
        assert!(
            !retry.is_finished(),
            "done before the take-down was confirmed"
        );
        active.pushes.ack(AckParams {
            event_ids: Vec::new(),
            read_elsewhere: vec![clear.seq],
        });
        assert_eq!(retry.await.unwrap(), PushOutcome::Nothing);

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_push_for_a_room_the_account_is_not_in_is_owed_nothing() {
        let (account, active, dir, _) =
            crate::account::auth::tests::signed_in(|request| {
                (request.method == "GET" && request.path.contains("/event/")).then(|| {
                if request.path.contains("unknown-yet") {
                    (200, json!({
                        "room_id": "!new:example.org", "event_id": "$unknown-yet",
                        "type": "m.room.message", "sender": "@writer:example.org",
                        "origin_server_ts": 2, "content": { "msgtype": "m.text", "body": "hi" },
                    }))
                } else {
                    (403, json!({ "errcode": "M_FORBIDDEN", "error": "not in the room" }))
                }
            })
            })
            .await;
        // Never joined here, and the homeserver says the account is not in
        // it: nothing is owed, and the push holds nothing behind it.
        let fresh = active
            .fetch_fresh(
                &OwnedRoomId::try_from("!elsewhere:example.org").unwrap(),
                &OwnedEventId::try_from("$elsewhere").unwrap(),
            )
            .await;
        assert!(matches!(fresh, Fresh::Refused), "{}", describe(&fresh));
        // A room the account can see the event of is still to come with a
        // sync: the push is tried again.
        let fresh = active
            .fetch_fresh(
                &OwnedRoomId::try_from("!new:example.org").unwrap(),
                &OwnedEventId::try_from("$unknown-yet").unwrap(),
            )
            .await;
        assert!(matches!(fresh, Fresh::Failed(_)), "{}", describe(&fresh));

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn describe(fresh: &Fresh) -> String {
        match fresh {
            Fresh::Event { .. } => "event".to_owned(),
            Fresh::Redacted => "redacted".to_owned(),
            Fresh::FilteredOut => "filtered out".to_owned(),
            Fresh::Invite(_) => "invite".to_owned(),
            Fresh::Refused => "refused".to_owned(),
            Fresh::Failed(outcome) => format!("{outcome:?}"),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_event_the_homeserver_refuses_is_owed_nothing() {
        let room_id = room_id!("!refused:example.org");
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |request| {
            if request.method == "POST" && request.path.contains("/join") {
                Some((200, json!({ "room_id": room_id })))
            } else if request.method == "GET" && request.path.contains("/event/") {
                Some(if request.path.ends_with("forbidden") {
                    (
                        403,
                        json!({ "errcode": "M_FORBIDDEN", "error": "not a member" }),
                    )
                } else if request.path.ends_with("unreachable") {
                    (
                        502,
                        json!({ "errcode": "M_UNKNOWN", "error": "bad gateway" }),
                    )
                } else {
                    (404, json!({ "errcode": "M_NOT_FOUND", "error": "gone" }))
                })
            } else {
                None
            }
        })
        .await;
        active.client.join_room_by_id(room_id).await.unwrap();
        let mut rules = UnreadRules::default();
        rules.defaults.room = MessageLevel::NotifyLoud;
        account.inner.set_unread_rules(rules).await.unwrap();
        let mut feed = active.notifications.subscribe();
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let ids =
            ["$gone", "$forbidden", "$unreachable"].map(|id| OwnedEventId::try_from(id).unwrap());
        for id in &ids {
            let mut joined = JoinedRoomUpdate::default();
            joined.timeline.events.push(TimelineEvent::from_plaintext(
                Raw::from_json_string(
                    json!({
                        "event_id": id, "type": "m.room.message", "sender": "@writer:example.org",
                        "origin_server_ts": 2, "content": { "msgtype": "m.text", "body": "hi" },
                    })
                    .to_string(),
                )
                .unwrap(),
            ));
            let mut updates = RoomUpdates::default();
            updates.joined.insert(room_id.to_owned(), joined);
            super::super::notifications::announce(&active, &updates).await;
            feed.try_recv().expect("told, not acknowledged");
        }

        // Handed over again: the homeserver says the event is gone or not
        // to be seen. What was told of it goes, and only once a notifier
        // confirmed that is nothing owed: a take-down nobody heard leaves
        // the push owed, and the next retry takes it down again.
        let clear = owed_after_take_down(&mut clears, {
            let (active, id) = (active.clone(), ids[0].clone());
            async move {
                active
                    .told_already(
                        &id,
                        &room_id.to_owned(),
                        &active.pushes.order.admit(None),
                        Instant::now() + Duration::from_secs(60),
                    )
                    .await;
            }
        })
        .await;
        assert_eq!(clear.event_id.as_deref(), Some("$gone"));
        assert!(
            active.told.lock().unwrap().sent("$gone").is_some(),
            "still owed"
        );
        let _notifier = active.pushes.acknowledger();
        for id in &ids[..2] {
            let (outcome, clear) = retried_with_notifier(&active, &mut clears, room_id, id).await;
            assert_eq!(outcome, Some(PushOutcome::Nothing), "{id}");
            assert_eq!(clear.event_id.as_deref(), Some(id.as_str()));
        }
        // A homeserver that fails for now leaves the push owed.
        let outcome = active
            .told_already(
                &ids[2],
                &room_id.to_owned(),
                &active.pushes.order.admit(None),
                Instant::now() + Duration::from_secs(10),
            )
            .await;
        assert!(
            matches!(outcome, Some(PushOutcome::Failed(_))),
            "{outcome:?}"
        );

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Pushes of different rooms never wait on each other; those of one
    /// room publish in the order they came; a clear waits for every push
    /// before it, and none waits for a clear.
    #[tokio::test]
    async fn pushes_keep_their_order_only_where_it_matters() {
        let order = Arc::new(Order::default());
        let porch = room_id!("!porch:example.org").to_owned();
        let annex = room_id!("!annex:example.org").to_owned();
        let soon = || Some(Instant::now() + Duration::from_millis(50));
        let first = order.admit(Some(porch.clone()));
        let other = order.admit(Some(annex.clone()));
        let second = order.admit(Some(porch.clone()));
        assert!(first.turn(soon()).await);
        assert!(other.turn(soon()).await, "another room waited");
        assert!(
            !second.turn(soon()).await,
            "a later push of the room went first"
        );
        let clear = order.admit(None);
        let after = order.admit(Some(annex.clone()));
        assert!(!clear.turn(soon()).await);
        let same = order.admit(Some(porch.clone()));
        let before_all = order.admit(Some(room_id!("!attic:example.org").to_owned()));
        assert!(before_all.turn(soon()).await, "a push waited for a clear");
        drop(first);
        assert!(second.turn(soon()).await);
        assert!(!clear.turn(soon()).await);
        let waiting = tokio::spawn(async move { clear.turn(None).await });
        drop(second);
        assert!(same.turn(soon()).await, "a push waited for a clear");
        drop(other);
        assert!(after.turn(soon()).await);
        assert!(waiting.await.unwrap());
        drop((after, same, before_all));
    }

    /// What is read again waits for the pushes under way, not for ever.
    #[tokio::test]
    async fn what_is_read_again_waits_for_the_pushes_under_way() {
        let order = Arc::new(Order::default());
        let long = Duration::from_secs(60);
        let asked = std::time::Instant::now();
        order.quiet(long).await;
        let push = order.admit(Some(ROOM.try_into().unwrap()));
        order.quiet(Duration::from_millis(50)).await;
        assert!(asked.elapsed() >= Duration::from_millis(50));
        let waiting = tokio::spawn({
            let order = order.clone();
            async move { order.quiet(long).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished(), "it went before the push");
        drop(push);
        waiting.await.unwrap();
        assert!(asked.elapsed() < long);
    }

    const ROOM: &str = "!push:example.org";
    const WRITER: &str = "@writer:example.org";

    fn message(id: &str, body: &str) -> serde_json::Value {
        json!({
            "room_id": ROOM, "event_id": id, "type": "m.room.message", "sender": WRITER,
            "origin_server_ts": 2, "content": { "msgtype": "m.text", "body": body },
        })
    }

    fn batch(events: Vec<serde_json::Value>) -> RoomUpdates {
        let mut joined = JoinedRoomUpdate::default();
        joined.timeline.events = events
            .into_iter()
            .map(|event| {
                TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
            })
            .collect();
        let mut updates = RoomUpdates::default();
        updates
            .joined
            .insert(room_id!("!push:example.org").to_owned(), joined);
        updates
    }

    /// An account in `ROOM`, every message of which notifies; the
    /// homeserver answers `/event/` with what `event` gives for the ID.
    async fn in_room(
        event: impl Fn(&str) -> Option<serde_json::Value> + Send + Sync + 'static,
    ) -> (
        crate::account::AccountBackend,
        Arc<Active>,
        std::path::PathBuf,
        matrix_sdk::event_cache::RoomEventCache,
        Arc<matrix_sdk::event_cache::EventCacheDropHandles>,
    ) {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |request| {
            if request.method == "POST" && request.path.contains("/join") {
                return Some((200, json!({ "room_id": ROOM })));
            }
            let id = request.path.split("/event/").nth(1)?;
            let id = id.replace("%24", "$");
            event(&id).map(|body| (200, body))
        })
        .await;
        active
            .client
            .join_room_by_id(room_id!("!push:example.org"))
            .await
            .unwrap();
        let mut rules = UnreadRules::default();
        rules.defaults.room = MessageLevel::NotifyLoud;
        account.inner.set_unread_rules(rules).await.unwrap();
        let (cache, handles) = active
            .client
            .event_cache()
            .unwrap()
            .room(room_id!("!push:example.org"))
            .await
            .unwrap();
        (account, active, dir, cache, handles)
    }

    fn told_of(id: &str, content: serde_json::Value) -> Notification {
        Notification {
            room_id: ROOM.to_owned(),
            event_id: id.to_owned(),
            sender: WRITER.to_owned(),
            sender_name: None,
            event_type: "m.room.message".to_owned(),
            content,
            sound: true,
            highlight: true,
            matched: None,
            ts: Some(3),
            shield: None,
            seq: None,
            room_name: None,
            text: String::new(),
        }
    }

    fn edit_of(id: &str, original: &str, me: &str) -> serde_json::Value {
        json!({
            "room_id": ROOM, "event_id": id, "type": "m.room.message", "sender": WRITER,
            "origin_server_ts": 3, "content": {
                "msgtype": "m.text", "body": "* the code is 4711",
                "m.new_content": { "msgtype": "m.text", "body": "the code is 4711" },
                "m.relates_to": { "rel_type": "m.replace", "event_id": original },
                "m.mentions": { "user_ids": [me] },
            },
        })
    }

    /// A deletion takes down what was told of the message and of its
    /// edits, again and again until a notifier acknowledges it, also in a
    /// later run; then they leave the list.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_deletion_takes_down_the_message_and_its_edits_until_acknowledged() {
        let (account, active, dir, cache, handles) = in_room(|_| None).await;
        let _feed = active.notifications.subscribe();
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let me = active.user_id.to_string();
        use super::super::notifications::tell;
        let told = tell(
            &active,
            told_of("$plain", json!({ "msgtype": "m.text", "body": "old news" })),
            true,
        );
        assert_eq!(told, Telling::Sent);
        let edit = edit_of("$edit", "$original", &me);
        assert_eq!(
            tell(&active, told_of("$edit", edit["content"].clone()), true),
            Telling::Sent
        );
        assert!(
            active
                .pushes
                .posted
                .lock()
                .unwrap()
                .iter()
                .any(|p| p.event_id == "$edit"
                    && p.edits.as_deref().map(EventId::as_str) == Some("$original")),
            "an edit listed without the message it edits"
        );

        let _notifier = active.pushes.acknowledger();
        let room = room_id!("!push:example.org");
        active.withdraw_deleted(room, event_id!("$plain")).await;
        active.withdraw_deleted(room, event_id!("$original")).await;
        // Two rounds, nothing acknowledged: each is taken down again.
        let mut seen: Vec<(String, u64)> = Vec::new();
        let until = Instant::now() + Duration::from_secs(20);
        while seen.iter().filter(|(id, _)| id == "$edit").count() < 2
            || seen.iter().filter(|(id, _)| id == "$plain").count() < 2
        {
            let left = until.saturating_duration_since(Instant::now());
            let clear = tokio::time::timeout(left, clears.recv())
                .await
                .unwrap_or_else(|_| panic!("not taken down again: {seen:?}"))
                .unwrap();
            assert_eq!(clear.room_id.as_deref(), Some(ROOM));
            seen.push((clear.event_id.unwrap_or_default(), clear.seq));
        }
        assert_eq!(
            seen.iter().filter(|(id, _)| id == "$original").count(),
            1,
            "{seen:?}"
        );
        // Still owed in a later run.
        assert!(active.pushes.save_posted().await);
        let later = Pushes::new(active.pushes.host.clone(), active.pushes.slot.clone());
        assert!(later.load_posted().await);
        let mut owed: Vec<String> = later
            .owed_withdrawals()
            .into_iter()
            .map(|p| p.event_id.to_string())
            .collect();
        owed.sort();
        assert_eq!(owed, ["$edit", "$plain"]);

        // Acknowledged: off the list, and taken down no more.
        let mut last: Vec<u64> = Vec::new();
        let until = Instant::now() + Duration::from_secs(20);
        while active.pushes.owed_withdrawals().len() == 2 && Instant::now() < until {
            while let Ok(clear) = clears.try_recv() {
                seen.push((clear.event_id.unwrap_or_default(), clear.seq));
            }
            last = seen.iter().map(|(_, seq)| *seq).collect();
            active.pushes.ack(AckParams {
                event_ids: Vec::new(),
                read_elsewhere: last.clone(),
            });
            tokio::time::sleep(Duration::from_millis(100)).await;
            if active.pushes.owed_withdrawals().is_empty() {
                break;
            }
        }
        let until = Instant::now() + Duration::from_secs(5);
        while !active.pushes.owed_withdrawals().is_empty() && Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(active.pushes.owed_withdrawals().is_empty(), "{last:?}");
        assert!(
            !active
                .pushes
                .posted
                .lock()
                .unwrap()
                .iter()
                .any(|p| p.event_id == "$plain" || p.event_id == "$edit")
        );
        while clears.try_recv().is_ok() {}
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert!(
            clears.try_recv().is_err(),
            "taken down after the acknowledgment"
        );

        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Where no notifier acknowledges (the desktop app, a browser), a
    /// deletion takes down what was told of the message and of its edits at
    /// once, each one time; what was told of others stays.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_deletion_takes_down_at_once_where_nobody_acknowledges() {
        let (account, active, dir, cache, handles) = in_room(|_| None).await;
        let mut feed = active.notifications.subscribe();
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let me = active.user_id.to_string();
        use super::super::notifications::tell;
        let text = |body: &str| json!({ "msgtype": "m.text", "body": body });
        let edit = edit_of("$edit", "$plain", &me);
        for told in [
            told_of("$plain", text("old news")),
            told_of("$edit", edit["content"].clone()),
            told_of("$other", text("stays")),
        ] {
            assert_eq!(tell(&active, told, true), Telling::Sent);
        }
        let texts: Vec<String> = std::iter::from_fn(|| feed.try_recv().ok())
            .map(|told| told.text)
            .collect();
        assert_eq!(texts, ["old news", "the code is 4711", "stays"]);

        let room = room_id!("!push:example.org");
        active.withdraw_deleted(room, event_id!("$plain")).await;
        let mut gone: Vec<String> = std::iter::from_fn(|| clears.try_recv().ok())
            .filter_map(|clear| clear.event_id)
            .collect();
        gone.sort();
        assert_eq!(gone, ["$edit", "$plain"]);

        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// An edit of a message deleted where this device holds no copy of it
    /// is never told: the homeserver is asked, and what it says is written
    /// down for later runs. An edit of a message it holds no copy of, but
    /// still there, is told by its own mention.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_edit_of_a_message_deleted_before_this_device_saw_it_is_never_told() {
        let (account, active, dir, cache, handles) = in_room(|id| match id {
            "$gone" => Some(json!({
                "room_id": ROOM, "event_id": "$gone", "type": "m.room.message",
                "sender": WRITER, "origin_server_ts": 1, "content": {},
                "unsigned": { "redacted_because": {
                    "event_id": "$gone-redaction", "type": "m.room.redaction", "sender": WRITER,
                    "origin_server_ts": 2, "redacts": "$gone", "content": { "redacts": "$gone" },
                } },
            })),
            "$there" => Some(message("$there", "the code is 1234")),
            _ => None,
        })
        .await;
        let mut feed = active.notifications.subscribe();
        let me = active.user_id.to_string();
        let gone = batch(vec![edit_of("$edit-gone", "$gone", &me)]);
        cache_and_announce(&active, &gone).await;
        assert!(
            feed.try_recv().is_err(),
            "an edit of a deleted message was told"
        );
        let there = batch(vec![edit_of("$edit-there", "$there", &me)]);
        cache_and_announce(&active, &there).await;
        assert_eq!(feed.try_recv().unwrap().event_id, "$edit-there");
        // Written down, for a later run that does not ask.
        let known = super::super::notifications::edited_deleted(
            &active,
            room_id!("!push:example.org"),
            event_id!("$gone"),
            false,
        )
        .await;
        assert_eq!(known, Ok(true));
        assert_eq!(
            active
                .search_known_redacted(ROOM, vec!["$gone".to_owned()])
                .await
                .map(|gone| gone.contains("$gone")),
            Some(true)
        );

        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A deletion that comes before the list of an earlier run is taken in,
    /// before its first read or after one that failed, marks what that list
    /// holds of the message and of its edits once it is: nothing is taken
    /// as not told meanwhile.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_deletion_before_the_list_is_taken_in_marks_what_the_list_holds() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let posted = |id: &str, edits: Option<&str>| Posted {
            room_id: OwnedRoomId::try_from(ROOM).unwrap(),
            event_id: OwnedEventId::try_from(id).unwrap(),
            edits: edits.map(|e| OwnedEventId::try_from(e).unwrap()),
            deleted: false,
            unread_by: None,
        };
        let earlier = vec![
            posted("$a", None),
            posted("$e", Some("$m")),
            posted("$b", None),
        ];
        for (failed_first, slot) in [(false, "early-before"), (true, "early-after")] {
            let name: String = posted_key(slot)
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                .collect();
            let file = dir.join("values").join(format!("{name}.json"));
            let _ = std::fs::remove_file(&file);
            // Unreadable for now: a directory where the file goes.
            std::fs::create_dir_all(&file).unwrap();
            let pushes = Pushes::new(active.pushes.host.clone(), slot.to_owned());
            if failed_first {
                assert!(!pushes.load_posted().await);
            }
            let room = room_id!("!push:example.org");
            // Not known either way: taken down at once too.
            assert!(!pushes.mark_deleted(room, event_id!("$a"), true));
            assert!(!pushes.mark_deleted(room, event_id!("$m"), true));
            if !failed_first {
                assert!(!pushes.load_posted().await);
            }
            std::fs::remove_dir(&file).unwrap();
            std::fs::write(&file, serde_json::to_string(&earlier).unwrap()).unwrap();
            assert!(pushes.load_posted().await);
            let mut owed: Vec<String> = pushes
                .owed_withdrawals()
                .into_iter()
                .map(|p| p.event_id.to_string())
                .collect();
            owed.sort();
            assert_eq!(owed, ["$a", "$e", "$m"], "failed first: {failed_first}");
            // Taken in: one not listed is known not to be.
            assert!(!pushes.mark_deleted(room, event_id!("$z"), true));
            assert!(!pushes.owed_withdrawals().iter().any(|p| p.event_id == "$z"));
            assert!(pushes.mark_deleted(room, event_id!("$b"), true));
        }
        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A deletion learned while the list of an earlier run cannot be read is
    /// on disk before anything else is done with it: a process stopped then
    /// leaves it to the next, which marks what the list holds of the message
    /// and of its edits once it can read it, and then lets the record go.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_deletion_learned_before_the_list_is_read_survives_the_process() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let slot = "early-stop";
        let file_of = |key: String| {
            let name: String = key
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                .collect();
            dir.join("values").join(format!("{name}.json"))
        };
        let file = file_of(posted_key(slot));
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_file(file_of(early_key(slot)));
        // Unreadable for now: a directory where the file goes.
        std::fs::create_dir_all(&file).unwrap();
        let host = active.pushes.host.clone();
        let room = room_id!("!push:example.org");
        {
            let first = Pushes::new(host.clone(), slot.to_owned());
            assert!(!first.load_posted().await);
            assert!(!first.note_deleted(room, event_id!("$m"), true).await);
            // The process stops here: only what is on disk is left.
        }
        assert!(host.load(&early_key(slot)).await.unwrap().is_some());
        let posted = |id: &str, edits: Option<&str>| Posted {
            room_id: OwnedRoomId::try_from(ROOM).unwrap(),
            event_id: OwnedEventId::try_from(id).unwrap(),
            edits: edits.map(|e| OwnedEventId::try_from(e).unwrap()),
            deleted: false,
            unread_by: None,
        };
        let earlier = vec![posted("$e", Some("$m")), posted("$b", None)];
        // The next process: its first read fails too, the second does not.
        let next = Pushes::new(host.clone(), slot.to_owned());
        assert!(!next.load_posted().await);
        std::fs::remove_dir(&file).unwrap();
        std::fs::write(&file, serde_json::to_string(&earlier).unwrap()).unwrap();
        assert!(next.load_posted().await);
        let mut owed: Vec<String> = next
            .owed_withdrawals()
            .into_iter()
            .map(|p| p.event_id.to_string())
            .collect();
        owed.sort();
        assert_eq!(owed, ["$e", "$m"]);
        let stored: Vec<Posted> =
            serde_json::from_str(&host.load(&posted_key(slot)).await.unwrap().unwrap()).unwrap();
        assert!(stored.iter().any(|p| p.event_id == "$e" && p.deleted));
        assert_eq!(host.load(&early_key(slot)).await.unwrap(), None);

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The list taken in, what it lists of messages the device knows
    /// deleted, or of edits of them, is owed a take-down, however that
    /// deletion was learned.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_list_taken_in_is_checked_against_the_deletions_known() {
        let (account, active, dir, cache, handles) = in_room(|_| None).await;
        let room = room_id!("!push:example.org");
        assert!(active.search_deleted_seen(ROOM, ["$gone".to_owned()]).await);
        active.pushes.note_posted(
            room.to_owned(),
            event_id!("$edit-of-gone").to_owned(),
            Some(event_id!("$gone").to_owned()),
        );
        active
            .pushes
            .note_posted(room.to_owned(), event_id!("$still").to_owned(), None);
        posted_deletions_task(active.clone()).await;
        let owed: Vec<String> = active
            .pushes
            .owed_withdrawals()
            .into_iter()
            .map(|p| p.event_id.to_string())
            .collect();
        assert_eq!(owed, ["$edit-of-gone"]);

        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The list taken in is checked for as long as the index cannot answer,
    /// however long that is: a device offline for many minutes still takes
    /// down the edit of a message whose deletion it learns once it answers.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_list_taken_in_is_checked_however_long_the_index_cannot_answer() {
        let (account, active, dir, cache, handles) = in_room(|_| None).await;
        let room = room_id!("!push:example.org");
        active.pushes.note_posted(
            room.to_owned(),
            event_id!("$edit-of-gone").to_owned(),
            Some(event_id!("$gone").to_owned()),
        );
        active
            .search
            .tombstones_fail
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let task = tokio::spawn(posted_deletions_task(active.clone()));
        // Far more than the sixty answers the check once waited for.
        let asked = POSTED_CHECK_RETRY * 80;
        tokio::time::sleep(asked).await;
        assert!(
            !task.is_finished(),
            "the check gave up while nothing could answer"
        );
        assert!(active.search_deleted_seen(ROOM, ["$gone".to_owned()]).await);
        active
            .search
            .tombstones_fail
            .store(false, std::sync::atomic::Ordering::SeqCst);
        tokio::time::timeout(Duration::from_secs(10), task)
            .await
            .expect("the check ended once the index answered")
            .unwrap();
        let owed: Vec<String> = active
            .pushes
            .owed_withdrawals()
            .into_iter()
            .map(|p| p.event_id.to_string())
            .collect();
        assert_eq!(owed, ["$edit-of-gone"]);

        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Where nothing can say whether the message an edit edits was deleted
    /// (the index cannot answer, the homeserver will not show it), the edit
    /// is told without what it says; the index answering, a message the
    /// homeserver will not show leaves the edit as it is.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_edit_is_told_without_its_text_while_nothing_can_say_its_message_was_deleted() {
        let (account, active, dir, cache, handles) = in_room(|_| None).await;
        let mut feed = active.notifications.subscribe();
        let me = active.user_id.to_string();
        let room = room_id!("!push:example.org");
        use super::super::notifications::edited_deleted;
        active
            .search
            .tombstones_fail
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            edited_deleted(&active, room, event_id!("$unseen"), true).await,
            Err(())
        );
        assert_eq!(
            edited_deleted(&active, room, event_id!("$unseen"), false).await,
            Err(())
        );
        cache_and_announce(&active, &batch(vec![edit_of("$edit-1", "$unseen", &me)])).await;
        let told = feed.try_recv().expect("a mention is still told");
        assert_eq!(told.event_id, "$edit-1");
        assert_eq!(told.content, json!({}), "told what the edit says");
        assert!(told.matched.is_none());

        active
            .search
            .tombstones_fail
            .store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            edited_deleted(&active, room, event_id!("$unseen"), true).await,
            Ok(false)
        );
        cache_and_announce(&active, &batch(vec![edit_of("$edit-2", "$unseen", &me)])).await;
        let told = feed.try_recv().expect("the edit was not told");
        assert_eq!(told.event_id, "$edit-2");
        assert_eq!(told.content["m.new_content"]["body"], "the code is 4711");

        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    async fn cache_and_announce(active: &Arc<Active>, updates: &RoomUpdates) {
        active
            .client
            .event_cache()
            .unwrap()
            .handle_room_updates(updates.clone())
            .await
            .unwrap();
        super::super::notifications::announce(active, updates).await;
    }

    /// A notification nobody acknowledged is told again for its push,
    /// however many went out after it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unacknowledged_notification_is_told_again_after_many_others() {
        let (account, active, dir, cache, handles) = in_room(|id| {
            let n = id.strip_prefix("$msg-")?;
            Some(message(id, &format!("message {n}")))
        })
        .await;
        let mut feed = active.notifications.subscribe();
        for n in 0..100 {
            let updates = batch(vec![message(&format!("$msg-{n}"), &format!("message {n}"))]);
            active
                .client
                .event_cache()
                .unwrap()
                .handle_room_updates(updates.clone())
                .await
                .unwrap();
            super::super::notifications::announce(&active, &updates).await;
            assert_eq!(feed.try_recv().unwrap().event_id, format!("$msg-{n}"));
        }
        let first = event_id!("$msg-0").to_owned();
        let (room, place) = (
            room_id!("!push:example.org").to_owned(),
            active.pushes.order.admit(None),
        );
        // It waits to be acknowledged until the deadline: past being told
        // again there is nothing more to see.
        let again = {
            let deadline = Instant::now() + Duration::from_secs(60);
            let replaying = active.told_already(&first, &room, &place, deadline);
            tokio::select! {
                biased;
                again = feed.recv() => again.expect("told again"),
                outcome = replaying => panic!("not told again: {outcome:?}"),
            }
        };
        assert_eq!(again.event_id, "$msg-0");
        assert_eq!(again.content["body"], "message 0");
        // Nobody acknowledges here: not done with.
        let deadline = Instant::now();
        let outcome = active.acknowledged(&first, deadline).await;
        assert!(
            matches!(&outcome, PushOutcome::Failed(e) if e.code == ErrorCode::Cancelled),
            "{outcome:?}"
        );
        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A retry of an edit nobody acknowledged checks the message it edits:
    /// deleted since, the edit is taken down, never told again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_retry_never_tells_an_edit_of_a_deleted_message() {
        fn edit() -> serde_json::Value {
            json!({
                "room_id": ROOM, "event_id": "$edit", "type": "m.room.message", "sender": WRITER,
                "origin_server_ts": 3, "content": {
                    "msgtype": "m.text", "body": "* see you at the dock",
                    "m.new_content": { "msgtype": "m.text", "body": "see you at the dock" },
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$original" },
                },
            })
        }
        let (account, active, dir, cache, handles) = in_room(|id| (id == "$edit").then(edit)).await;
        let mut feed = active.notifications.subscribe();
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let updates = batch(vec![message("$original", "see you"), edit()]);
        active
            .client
            .event_cache()
            .unwrap()
            .handle_room_updates(updates.clone())
            .await
            .unwrap();
        super::super::notifications::announce(&active, &updates).await;
        assert_eq!(feed.try_recv().unwrap().event_id, "$original");
        // An ordinary edit tells nothing new; told here as one that does,
        // as an edit adding a mention would be.
        if feed.try_recv().is_err() {
            let told = super::super::notifications::tell(
                &active,
                dirac_protocol::notifications::Notification {
                    room_id: ROOM.to_owned(),
                    event_id: "$edit".to_owned(),
                    sender: WRITER.to_owned(),
                    sender_name: None,
                    event_type: "m.room.message".to_owned(),
                    content: edit()["content"].clone(),
                    sound: true,
                    highlight: true,
                    matched: None,
                    ts: Some(3),
                    shield: None,
                    seq: None,
                    room_name: None,
                    text: String::new(),
                },
                true,
            );
            assert_eq!(told, Telling::Sent);
            feed.try_recv().unwrap();
        }
        active
            .client
            .event_cache()
            .unwrap()
            .handle_room_updates(batch(vec![json!({
                "event_id": "$redaction", "type": "m.room.redaction", "sender": WRITER,
                "origin_server_ts": 4, "redacts": "$original", "content": { "redacts": "$original" },
            })]))
            .await
            .unwrap();
        // Nobody acknowledges the take-down here: the push stays owed.
        let clear = owed_after_take_down(&mut clears, {
            let active = active.clone();
            async move {
                active
                    .told_already(
                        &event_id!("$edit").to_owned(),
                        &room_id!("!push:example.org").to_owned(),
                        &active.pushes.order.admit(None),
                        Instant::now() + Duration::from_secs(60),
                    )
                    .await;
            }
        })
        .await;
        assert!(
            feed.try_recv().is_err(),
            "the edit of a deleted message was told again"
        );
        assert_eq!(clear.event_id.as_deref(), Some("$edit"));
        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A sync that brings a message and its deletion together tells nothing
    /// of it; a deletion handed on takes down what was told of the event.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_deleted_in_its_own_sync_is_never_told_and_a_deletion_takes_it_down() {
        let (account, active, dir, cache, handles) = in_room(|_| None).await;
        let mut feed = active.notifications.subscribe();
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let updates = batch(vec![
            message("$regret", "this was a mistake"),
            json!({
                "event_id": "$redaction", "type": "m.room.redaction", "sender": WRITER,
                "origin_server_ts": 3, "redacts": "$regret", "content": { "redacts": "$regret" },
            }),
        ]);
        active
            .client
            .event_cache()
            .unwrap()
            .handle_room_updates(updates.clone())
            .await
            .unwrap();
        super::super::notifications::announce(&active, &updates).await;
        assert!(feed.try_recv().is_err(), "a deleted message was told");

        let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
        let handle = active
            .client
            .add_event_handler(|_: Raw<matrix_sdk::ruma::events::AnySyncTimelineEvent>| async {});
        let task = tokio::spawn(super::super::notifications::announce_task(
            active.clone(),
            receiver,
            handle,
        ));
        sender
            .send(super::super::notifications::Live {
                rooms: RoomUpdates::default(),
                removed: vec![(
                    room_id!("!push:example.org").to_owned(),
                    event_id!("$told-earlier").to_owned(),
                )],
            })
            .unwrap();
        let clear = tokio::time::timeout(Duration::from_secs(5), clears.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(clear.event_id.as_deref(), Some("$told-earlier"));
        assert_eq!(clear.room_id.as_deref(), Some(ROOM));
        drop(sender);
        let _ = task.await;
        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_push_does_not_replay_a_notification_after_its_event_is_deleted() {
        let room_id = room_id!("!push:example.org");
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |request| {
            if request.method == "POST" && request.path.contains("/join") {
                Some((200, json!({ "room_id": room_id })))
            } else if request.method == "GET"
                && request.path.contains("/event/")
                && request.path.ends_with("remote-deleted")
            {
                Some((200, json!({
                    "room_id": room_id, "event_id": "$remote-deleted", "type": "m.room.message",
                    "sender": "@writer:example.org", "origin_server_ts": 2, "content": {},
                    "unsigned": { "redacted_because": {
                        "event_id": "$remote-redaction", "type": "m.room.redaction",
                        "sender": "@writer:example.org", "origin_server_ts": 3,
                        "redacts": "$remote-deleted", "content": { "redacts": "$remote-deleted" },
                    } },
                })))
            } else {
                None
            }
        })
        .await;
        active.client.join_room_by_id(room_id).await.unwrap();
        let mut rules = UnreadRules::default();
        rules.defaults.room = MessageLevel::NotifyLoud;
        account.inner.set_unread_rules(rules).await.unwrap();
        let cache = active.client.event_cache().unwrap();
        let cache_handles = cache.room(room_id).await.unwrap();
        let mut feed = active.notifications.subscribe();
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let updates = |event: serde_json::Value| {
            let mut joined = JoinedRoomUpdate::default();
            joined.timeline.events.push(TimelineEvent::from_plaintext(
                Raw::from_json_string(event.to_string()).unwrap(),
            ));
            let mut updates = RoomUpdates::default();
            updates.joined.insert(room_id.to_owned(), joined);
            updates
        };
        let cached_id = event_id!("$deleted").to_owned();
        let remote_id = event_id!("$remote-deleted").to_owned();
        for id in [&cached_id, &remote_id] {
            let message = updates(json!({
                "event_id": id, "type": "m.room.message", "sender": "@writer:example.org",
                "origin_server_ts": 2, "content": { "msgtype": "m.text", "body": "delete this" },
            }));
            cache.handle_room_updates(message.clone()).await.unwrap();
            super::super::notifications::announce(&active, &message).await;
            assert_eq!(feed.try_recv().unwrap().content["body"], "delete this");
        }
        cache
            .handle_room_updates(updates(json!({
                "event_id": "$redaction", "type": "m.room.redaction", "sender": "@writer:example.org",
                "origin_server_ts": 3, "redacts": cached_id, "content": { "redacts": cached_id },
            })))
            .await
            .unwrap();

        let _notifier = active.pushes.acknowledger();
        // A deletion the retry finds but cannot write down fails the retry,
        // which comes again; nothing is taken down meanwhile.
        let mut window = active.pushes.read_elsewhere.subscribe();
        active
            .search
            .failing_record
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let outcome = active
            .told_already(
                &remote_id,
                &room_id.to_owned(),
                &active.pushes.order.admit(None),
                Instant::now() + Duration::from_secs(3),
            )
            .await;
        assert!(
            matches!(outcome, Some(PushOutcome::Failed(_))),
            "a deletion that was not written down settled the retry: {outcome:?}"
        );
        assert!(feed.try_recv().is_err());
        while let Ok(clear) = window.try_recv() {
            assert_ne!(clear.event_id.as_deref(), Some(remote_id.as_str()));
        }
        active
            .search
            .failing_record
            .store(false, std::sync::atomic::Ordering::SeqCst);

        for id in [&cached_id, &remote_id] {
            let (outcome, clear) = retried_with_notifier(&active, &mut clears, room_id, id).await;
            assert!(
                feed.try_recv().is_err(),
                "the retry repeated the deleted text: {outcome:?}"
            );
            assert_eq!(outcome, Some(PushOutcome::Nothing));
            assert_eq!(clear.event_id.as_deref(), Some(id.as_str()));
            assert_eq!(clear.room_id.as_deref(), Some(room_id.as_str()));
        }

        account.shutdown().await;
        drop((account, active, cache_handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_list_of_what_was_told_keeps_each_room_s_newest() {
        let posted = |room: usize, event: usize| Posted {
            room_id: OwnedRoomId::try_from(format!("!r{room}:example.org")).unwrap(),
            event_id: OwnedEventId::try_from(format!("$e{room}-{event}")).unwrap(),
            edits: None,
            deleted: false,
            unread_by: None,
        };
        // One room told of early, then a busy room: the early room stays.
        let mut list = vec![posted(0, 0)];
        list.extend((0..200).map(|i| posted(1, i)));
        trim_posted(&mut list);
        assert!(
            list.contains(&posted(0, 0)),
            "a room pushed out by another's"
        );
        assert_eq!(
            list.iter()
                .filter(|p| p.room_id == posted(1, 0).room_id)
                .count(),
            8
        );
        assert!(list.contains(&posted(1, 199)));
        // More rooms than kept: the rooms told of last stay.
        let mut list: Vec<Posted> = (0..300).map(|room| posted(room, 0)).collect();
        trim_posted(&mut list);
        assert_eq!(list.len(), POSTED_ROOMS);
        assert!(list.contains(&posted(299, 0)) && !list.contains(&posted(0, 0)));
    }

    /// A list that cannot be read now is neither taken as empty nor written
    /// over: read once it can be, with what was told meanwhile.
    #[tokio::test]
    async fn a_list_of_what_was_told_that_cannot_be_read_is_kept() {
        let dir = std::env::temp_dir().join(format!("dirac-posted-{}", crate::util::random_id()));
        let host = Arc::new(crate::host::native::DirHost::new(&dir, "test"));
        let slot = "unread-list";
        let name: String = posted_key(slot)
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let file = dir.join("values").join(format!("{name}.json"));
        // Unreadable for now: a directory where the file goes.
        std::fs::create_dir_all(&file).unwrap();
        let pushes = Pushes::new(host, slot.to_owned());
        assert!(!pushes.load_posted().await);
        let told = Posted {
            room_id: OwnedRoomId::try_from("!room:example.org").unwrap(),
            event_id: OwnedEventId::try_from("$told").unwrap(),
            edits: None,
            deleted: false,
            unread_by: None,
        };
        pushes.note_posted(told.room_id.clone(), told.event_id.clone(), None);
        assert!(!pushes.save_posted().await, "written over the unread list");
        assert!(file.is_dir());
        // Readable again, with what an earlier run listed.
        std::fs::remove_dir(&file).unwrap();
        let earlier = Posted {
            room_id: OwnedRoomId::try_from("!earlier:example.org").unwrap(),
            event_id: OwnedEventId::try_from("$earlier").unwrap(),
            edits: None,
            deleted: false,
            unread_by: None,
        };
        std::fs::write(
            &file,
            serde_json::to_string(&vec![earlier.clone()]).unwrap(),
        )
        .unwrap();
        assert!(pushes.load_posted().await);
        let expected = vec![earlier, told];
        assert_eq!(*pushes.posted.lock().unwrap(), expected);
        assert!(pushes.save_posted().await);
        let saved: Vec<Posted> = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(saved, expected);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// What a push keeps unread joins what an earlier run kept, also when the
    /// push comes before that was read; an entry that names no session of its
    /// key (an earlier build's) stays.
    #[tokio::test]
    async fn what_a_push_keeps_unread_never_writes_over_an_earlier_run_s() {
        let dir = std::env::temp_dir().join(format!("dirac-unread-{}", crate::util::random_id()));
        let host = Arc::new(crate::host::native::DirHost::new(&dir, "test"));
        let slot = "unread-kept";
        let earlier = r#"[{"roomId":"!a:example.org","eventId":"$earlier","shown":true}]"#;
        host.save(&unread_key(slot), earlier).await.unwrap();
        let kept = |id: &str| Kept {
            room_id: OwnedRoomId::try_from("!a:example.org").unwrap(),
            event_id: OwnedEventId::try_from(id).unwrap(),
            shown: true,
            session_id: Some("session".to_owned()),
        };
        let ids = |pushes: &Pushes| -> Vec<String> {
            let kept = pushes.kept_of(|_| true);
            kept.iter().map(|k| k.event_id.to_string()).collect()
        };
        let first = Pushes::new(host.clone(), slot.to_owned());
        first.keep_unread(kept("$now")).await;
        assert_eq!(ids(&first), ["$earlier", "$now"]);
        let next = Pushes::new(host.clone(), slot.to_owned());
        next.forget_unread(&[kept("$now").event_id]).await;
        assert_eq!(ids(&next), ["$earlier"]);
        let last = Pushes::new(host, slot.to_owned());
        assert!(last.load_unread().await);
        assert_eq!(ids(&last), ["$earlier"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A notification of the live sync is on the device's list before it
    /// goes out: a process that ends at any step after it is told finds it
    /// there. Each one is numbered, rising.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_live_notification_is_listed_on_disk_before_it_goes_out() {
        let room_id = room_id!("!listed:example.org");
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |request| {
            (request.method == "POST" && request.path.contains("/join"))
                .then(|| (200, json!({ "room_id": room_id })))
        })
        .await;
        active.client.join_room_by_id(room_id).await.unwrap();
        let mut rules = UnreadRules::default();
        rules.defaults.room = MessageLevel::NotifyLoud;
        account.inner.set_unread_rules(rules).await.unwrap();
        let name: String = posted_key(&active.pushes.slot)
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let file = dir.join("values").join(format!("{name}.json"));
        let mut feed = active.notifications.subscribe();
        // Reads the list the moment each notification goes out.
        let watcher = {
            let file = file.clone();
            std::thread::spawn(move || {
                let mut seen = Vec::new();
                for _ in 0..2 {
                    let told = feed.blocking_recv().unwrap();
                    let on_disk = std::fs::read_to_string(&file).unwrap_or_default();
                    seen.push((told.seq, on_disk.contains(&told.event_id)));
                }
                seen
            })
        };
        for id in ["$first", "$second"] {
            let mut joined = JoinedRoomUpdate::default();
            joined.timeline.events.push(TimelineEvent::from_plaintext(
                Raw::from_json_string(
                    json!({
                        "event_id": id, "type": "m.room.message", "sender": "@writer:example.org",
                        "origin_server_ts": 2, "content": { "msgtype": "m.text", "body": "hi" },
                    })
                    .to_string(),
                )
                .unwrap(),
            ));
            let mut updates = RoomUpdates::default();
            updates.joined.insert(room_id.to_owned(), joined);
            super::super::notifications::announce(&active, &updates).await;
        }
        let seen = watcher.join().unwrap();
        assert!(
            seen.iter().all(|(_, listed)| *listed),
            "told before listed: {seen:?}"
        );
        let (first, second) = (seen[0].0.unwrap(), seen[1].0.unwrap());
        assert!(second > first, "{seen:?}");
        // A process started now reads both.
        let next = Pushes::new(active.pushes.host.clone(), active.pushes.slot.clone());
        assert!(next.load_posted().await);
        let listed: Vec<String> = next
            .posted
            .lock()
            .unwrap()
            .iter()
            .map(|p| p.event_id.to_string())
            .collect();
        assert_eq!(listed, ["$first", "$second"]);

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A message a push told, which a later sync brings together with its
    /// read, is taken down by that sync; one that no sync brought yet stays,
    /// and so does one that came after the read.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_told_by_a_push_goes_when_a_sync_brings_it_read() {
        let (account, active, dir, cache, handles) = in_room(|_| None).await;
        let room_id = room_id!("!push:example.org");
        let mut clears = active.pushes.read_elsewhere.subscribe();
        let mut feed = active.notifications.subscribe();
        for id in ["$read", "$not-here", "$after"] {
            let content = json!({ "msgtype": "m.text", "body": "hello" });
            tell(&active, told_of(id, content), true);
            assert_eq!(feed.try_recv().unwrap().event_id, id);
        }
        active.retire_read_by_sync(room_id, false).await;
        assert!(clears.try_recv().is_err(), "taken down before any sync");

        // The account wrote on another device after the first message.
        let own = json!({
            "room_id": ROOM, "event_id": "$own", "type": "m.room.message",
            "sender": active.user_id, "origin_server_ts": 3,
            "content": { "msgtype": "m.text", "body": "on it" },
        });
        active
            .client
            .event_cache()
            .unwrap()
            .handle_room_updates(batch(vec![
                message("$read", "hello"),
                own,
                message("$after", "hello"),
            ]))
            .await
            .unwrap();
        active.retire_read_by_sync(room_id, false).await;
        let clear = clears.try_recv().expect("the read message was taken down");
        assert_eq!(clear.room_id.as_deref(), Some(ROOM));
        assert_eq!(clear.event_id.as_deref(), Some("$read"));
        assert!(
            clears.try_recv().is_err(),
            "an unread message was taken down"
        );
        // Once.
        active.retire_read_by_sync(room_id, false).await;
        assert!(clears.try_recv().is_err());
        account.shutdown().await;
        drop((account, active, cache, handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A push of a notification a notifier acknowledged is done with only
    /// once the device's list of what was told holds it on disk: a process
    /// that ends before still knows of it after.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_acknowledged_retry_waits_for_the_list_on_disk() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        assert!(active.pushes.load_posted().await);
        let name: String = posted_key(&active.pushes.slot)
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let file = dir.join("values").join(format!("{name}.json"));
        let _ = std::fs::remove_file(&file);
        // Not writable for now: a directory where the file goes.
        std::fs::create_dir_all(&file).unwrap();
        let id = OwnedEventId::try_from("$acked").unwrap();
        active.pushes.note_posted(
            OwnedRoomId::try_from("!room:example.org").unwrap(),
            id.clone(),
            None,
        );
        active.pushes.ack(AckParams {
            event_ids: vec![id.to_string()],
            read_elsewhere: Vec::new(),
        });
        let outcome = active
            .told_already(
                &id,
                &OwnedRoomId::try_from("!room:example.org").unwrap(),
                &active.pushes.order.admit(None),
                Instant::now() + Duration::from_millis(800),
            )
            .await;
        assert!(
            matches!(&outcome, Some(PushOutcome::Failed(e)) if e.code == ErrorCode::Timeout),
            "{outcome:?}"
        );
        std::fs::remove_dir(&file).unwrap();
        assert_eq!(
            active
                .told_already(
                    &id,
                    &OwnedRoomId::try_from("!room:example.org").unwrap(),
                    &active.pushes.order.admit(None),
                    Instant::now() + Duration::from_secs(10),
                )
                .await,
            Some(PushOutcome::Nothing)
        );
        assert!(std::fs::read_to_string(&file).unwrap().contains("$acked"));

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Acknowledges every notification told, as a notifier does, and keeps
    /// them for the test.
    fn notifier(active: &Arc<Active>) -> (Acknowledger, Arc<Mutex<Vec<Notification>>>) {
        let notifier = active.pushes.acknowledger();
        let told = Arc::new(Mutex::new(Vec::new()));
        let mut feed = active.notifications.subscribe();
        let (kept, active) = (told.clone(), active.clone());
        tokio::spawn(async move {
            while let Ok(notification) = feed.recv().await {
                // Kept before it is acknowledged: the push is done with
                // once it is, and the test then reads what was told.
                let event_id = notification.event_id.clone();
                kept.lock().unwrap().push(notification);
                active.pushes.ack(AckParams {
                    event_ids: vec![event_id],
                    read_elsewhere: Vec::new(),
                });
            }
        });
        (notifier, told)
    }

    fn pushed(room_id: &str, event_id: &str) -> crate::push::Push {
        crate::push::Push {
            tag: "test".to_owned(),
            room_id: Some(room_id.to_owned()),
            event_id: Some(event_id.to_owned()),
            unread: None,
            high_priority: false,
        }
    }

    const BLOCK_ROOM: &str = "!hall:example.org";
    const BLOCK_WRITER: &str = "@writer:example.org";

    fn pushed_message(id: &str, mention: bool) -> serde_json::Value {
        let mut content = json!({ "msgtype": "m.text", "body": "hello there" });
        if mention {
            content["m.mentions"] = json!({ "user_ids": ["@me:example.org"] });
        }
        json!({
            "type": "m.room.message", "event_id": id, "room_id": BLOCK_ROOM,
            "sender": BLOCK_WRITER, "origin_server_ts": 2, "content": content,
        })
    }

    fn account_data_asked(log: &crate::account::fake::Log) -> usize {
        log.lock()
            .unwrap()
            .iter()
            .filter(|line| {
                line.starts_with("GET ")
                    && line.contains("/account_data/chat.dirac.blocked_mentions.v1.")
            })
            .count()
    }

    /// With the app closed and the push's small sync failing: an ordinary
    /// message asks nothing about the sender's setting, and a mention asks
    /// once, briefly; a homeserver that never answers leaves the setting
    /// last known to decide, and the push is told within its time.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stalled_setting_never_holds_up_a_push() {
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": BLOCK_ROOM })))
            } else if path.ends_with("/sync") {
                Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })))
            } else if received.method == "GET" && path.contains("/context/") {
                let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                Some((
                    200,
                    json!({
                        "event": pushed_message(&id, id.contains("mention")),
                        "events_before": [], "events_after": [], "state": [],
                    }),
                ))
            } else if received.method == "GET" && path.contains("/event/") {
                let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                Some((200, pushed_message(&id, id.contains("mention"))))
            } else if received.method == "GET"
                && path.contains("/account_data/chat.dirac.blocked_mentions.v1.")
            {
                std::thread::sleep(Duration::from_millis(800));
                Some((404, json!({ "errcode": "M_NOT_FOUND", "error": "none" })))
            } else {
                None
            }
        })
        .await;
        let room_id = room_id!("!hall:example.org");
        active.client.join_room_by_id(room_id).await.unwrap();
        let (_notifier, told) = notifier(&active);

        let outcome = active
            .handle_push(
                &pushed(BLOCK_ROOM, "$plain"),
                Instant::now() + Duration::from_secs(10),
            )
            .await;
        assert_eq!(outcome, PushOutcome::Nothing);
        assert_eq!(account_data_asked(&log), 0, "asked for an ordinary message");

        let started = Instant::now();
        let outcome = active
            .handle_push(
                &pushed(BLOCK_ROOM, "$mention"),
                started + Duration::from_secs(10),
            )
            .await;
        assert_eq!(outcome, PushOutcome::Notified, "{:?}", started.elapsed());
        assert!(started.elapsed() < Duration::from_secs(9));
        assert_eq!(account_data_asked(&log), 1, "asked once, without retries");
        let told = told.lock().unwrap().clone();
        assert_eq!(told.len(), 1);
        assert!(
            told[0].matched.is_some(),
            "told as a mention: {:?}",
            told[0]
        );

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A push whose small sync fails, in a room the notification client
    /// kept from an earlier push: the setting that push brought is not
    /// taken for the account's now. Blocked on another device meanwhile,
    /// the sender's mention is told as an ordinary message (here: not).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_small_sync_does_not_go_by_an_earlier_push_s_data() {
        use std::sync::atomic::AtomicBool;
        let key = super::super::blocked_mentions::event_type_for(BLOCK_WRITER);
        let sync_fails = Arc::new(AtomicBool::new(false));
        let blocked = Arc::new(AtomicBool::new(false));
        let (account, active, dir, log) = crate::account::auth::tests::signed_in({
            let (sync_fails, blocked) = (sync_fails.clone(), blocked.clone());
            move |received| {
                let path = received.path.as_str();
                let entry = json!({ "user_id": BLOCK_WRITER, "blocked": blocked.load(Ordering::SeqCst) });
                if received.method == "POST" && path.contains("/join") {
                    Some((200, json!({ "room_id": BLOCK_ROOM })))
                } else if path.ends_with("/sync") && received.body["conn_id"] == "notifications" {
                    if sync_fails.load(Ordering::SeqCst) {
                        return Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })));
                    }
                    Some((
                        200,
                        json!({
                            "pos": "1",
                            "rooms": { BLOCK_ROOM: { "initial": true, "timeline": [pushed_message("$first", true)] } },
                            "extensions": { "account_data": { "global": [
                                { "type": key, "content": entry },
                            ] } },
                        }),
                    ))
                } else if path.ends_with("/sync") {
                    Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })))
                } else if received.method == "GET" && path.contains("/context/") {
                    let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                    Some((
                        200,
                        json!({
                            "event": pushed_message(&id, true),
                            "events_before": [], "events_after": [], "state": [],
                        }),
                    ))
                } else if received.method == "GET" && path.contains("/event/") {
                    let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                    Some((200, pushed_message(&id, true)))
                } else if received.method == "GET" && path.contains("/account_data/chat.dirac.blocked_mentions.v1.") {
                    Some((200, entry))
                } else {
                    None
                }
            }
        })
        .await;
        let room_id = room_id!("!hall:example.org");
        active.client.join_room_by_id(room_id).await.unwrap();
        let (_notifier, told) = notifier(&active);

        // Allowed, as the small sync brings it: told as a mention, without
        // asking.
        let outcome = active
            .handle_push(
                &pushed(BLOCK_ROOM, "$first"),
                Instant::now() + Duration::from_secs(10),
            )
            .await;
        assert_eq!(outcome, PushOutcome::Notified);
        assert_eq!(account_data_asked(&log), 0, "the small sync said it");

        // Blocked on another device; this push's small sync fails.
        blocked.store(true, Ordering::SeqCst);
        sync_fails.store(true, Ordering::SeqCst);
        let outcome = active
            .handle_push(
                &pushed(BLOCK_ROOM, "$second"),
                Instant::now() + Duration::from_secs(10),
            )
            .await;
        assert_eq!(
            outcome,
            PushOutcome::Nothing,
            "told: {:?}",
            told.lock().unwrap()
        );
        assert_eq!(account_data_asked(&log), 1);
        assert_eq!(told.lock().unwrap().len(), 1);

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// With the app closed, a level the user changed on another device counts
    /// for the next push already: its small sync brings the account's
    /// settings, and nothing else is asked for them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_push_goes_by_a_level_changed_on_another_device() {
        use dirac_protocol::notifications::UnreadRules;
        let level = Arc::new(Mutex::new("ignore"));
        let said = level.clone();
        let events = Arc::new(AtomicUsize::new(0));
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": BLOCK_ROOM })))
            } else if path.ends_with("/sync") && received.body["conn_id"] == "notifications" {
                let nth = events.fetch_add(1, Ordering::SeqCst);
                let entry = json!({ "v": *said.lock().unwrap(), "t": 1_000 + nth });
                Some((
                    200,
                    json!({
                        "pos": nth.to_string(),
                        "rooms": { BLOCK_ROOM: {
                            "initial": true,
                            "timeline": [pushed_message(&format!("$plain{nth}"), false)],
                        } },
                        "extensions": { "account_data": { "global": [{
                            "type": "chat.dirac.account_settings",
                            "content": { "v": 1, "s": { "levels.room": entry } },
                        }] } },
                    }),
                ))
            } else if path.ends_with("/sync") {
                Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })))
            } else if received.method == "GET"
                && (path.contains("/event/") || path.contains("/context/"))
            {
                let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                let event = pushed_message(&id, false);
                Some((
                    200,
                    match path.contains("/event/") {
                        true => event,
                        false => json!({
                            "event": event,
                            "events_before": [], "events_after": [], "state": [],
                        }),
                    },
                ))
            } else {
                None
            }
        })
        .await;
        let room_id = room_id!("!hall:example.org");
        active.client.join_room_by_id(room_id).await.unwrap();
        let rules = UnreadRules {
            from_settings: true,
            ..UnreadRules::default()
        };
        account.inner.set_unread_rules(rules).await.unwrap();
        let (_notifier, told) = notifier(&active);
        for (id, now, outcome) in [
            ("$plain0", "ignore", PushOutcome::Nothing),
            ("$plain1", "notifyLoud", PushOutcome::Notified),
            ("$plain2", "showUnread", PushOutcome::Nothing),
        ] {
            *level.lock().unwrap() = now;
            let deadline = Instant::now() + Duration::from_secs(10);
            let push = pushed(BLOCK_ROOM, id);
            assert_eq!(active.handle_push(&push, deadline).await, outcome, "{now}");
        }
        assert_eq!(told.lock().unwrap().len(), 1);
        let asks = |line: &String| line.contains("/account_data/chat.dirac.account");
        assert!(!log.lock().unwrap().iter().any(asks));

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// What a push brings without its key is told as unread only where it
    /// would notify as an ordinary message once it is read, as the sync has
    /// it: not an edit, a reply in a thread or what only refers to a
    /// message. Each is kept until its key comes: it may name the user.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_push_without_its_key_goes_by_what_the_event_relates_to() {
        use dirac_protocol::notifications::{MessageLevel, UnreadRules};
        const EVENTS: [(&str, Option<&str>, bool); 6] = [
            ("$message", None, true),
            (
                "$answer",
                Some(r#"{ "m.in_reply_to": { "event_id": "$before" } }"#),
                true,
            ),
            (
                "$threadAnswer",
                Some(
                    r#"{ "rel_type": "m.thread", "event_id": "$root", "is_falling_back": false,
                        "m.in_reply_to": { "event_id": "$before" } }"#,
                ),
                true,
            ),
            (
                "$thread",
                Some(
                    r#"{ "rel_type": "m.thread", "event_id": "$root", "is_falling_back": true,
                        "m.in_reply_to": { "event_id": "$before" } }"#,
                ),
                false,
            ),
            (
                "$edit",
                Some(r#"{ "rel_type": "m.replace", "event_id": "$before" }"#),
                false,
            ),
            (
                "$vote",
                Some(r#"{ "rel_type": "m.reference", "event_id": "$before" }"#),
                false,
            ),
        ];
        let sealed = |id: &str| {
            let relation = EVENTS.iter().find(|(known, ..)| *known == id)?.1;
            let mut event = pushed_message(id, false);
            event["type"] = json!(ENCRYPTED);
            event["content"] = json!({
                "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "AwgAEhA",
                "session_id": "none-here", "sender_key": "none", "device_id": "WRITER",
            });
            if let Some(relation) = relation {
                event["content"]["m.relates_to"] = serde_json::from_str(relation).unwrap();
            }
            Some(event)
        };
        let (account, active, dir, _log) =
            crate::account::auth::tests::signed_in(move |received| {
                let path = received.path.as_str();
                if received.method == "POST" && path.contains("/join") {
                    Some((200, json!({ "room_id": BLOCK_ROOM })))
                } else if path.ends_with("/sync") {
                    Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })))
                } else if received.method == "GET"
                    && (path.contains("/event/") || path.contains("/context/"))
                {
                    let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                    let event = sealed(id.split('?').next().unwrap())?;
                    Some((
                        200,
                        match path.contains("/event/") {
                            true => event,
                            false => json!({
                                "event": event,
                                "events_before": [], "events_after": [], "state": [],
                            }),
                        },
                    ))
                } else {
                    None
                }
            })
            .await;
        let room_id = room_id!("!hall:example.org");
        active.client.join_room_by_id(room_id).await.unwrap();
        active.sync.stop().await;
        let mut rules = UnreadRules::default();
        rules.defaults.room = MessageLevel::NotifyLoud;
        rules.defaults.encrypted_room = MessageLevel::NotifyLoud;
        account.inner.set_unread_rules(rules).await.unwrap();
        let (_notifier, told) = notifier(&active);
        for (id, _, tells) in EVENTS {
            let deadline = Instant::now() + Duration::from_secs(10);
            let outcome = active.handle_push(&pushed(BLOCK_ROOM, id), deadline).await;
            let expected = match tells {
                true => PushOutcome::Notified,
                false => PushOutcome::Nothing,
            };
            assert_eq!(outcome, expected, "{id}");
            let event_id = OwnedEventId::try_from(id).unwrap();
            let kept = active.pushes.kept(&event_id).expect("kept for its key");
            assert_eq!(kept.shown, tells, "{id}");
        }
        let told: Vec<_> = told
            .lock()
            .unwrap()
            .iter()
            .map(|n| n.event_id.clone())
            .collect();
        assert_eq!(told, ["$message", "$answer", "$threadAnswer"]);

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A room key for `room_id`, here as an import brings it: its session.
    async fn import_a_room_key(active: &Active, room_id: &str) -> String {
        use matrix_sdk_base::crypto::{
            olm::ExportedRoomKey,
            vodozemac::{
                Curve25519PublicKey, Curve25519SecretKey,
                megolm::{GroupSession, InboundGroupSession, SessionConfig},
            },
        };
        let session = GroupSession::new(SessionConfig::version_1());
        let mut inbound =
            InboundGroupSession::new(&session.session_key(), SessionConfig::version_1());
        let sender_key = Curve25519PublicKey::from(&Curve25519SecretKey::new());
        let key: ExportedRoomKey = serde_json::from_value(json!({
            "algorithm": "m.megolm.v1.aes-sha2",
            "room_id": room_id,
            "sender_key": sender_key.to_base64(),
            "session_id": session.session_id(),
            "session_key": inbound.export_at(0).unwrap().to_base64(),
            "sender_claimed_keys": {},
            "forwarding_curve25519_key_chain": [],
        }))
        .unwrap();
        let export =
            matrix_sdk_base::crypto::encrypt_room_key_export(&[key], "passphrase", 1).unwrap();
        active
            .client
            .encryption()
            .import_room_keys_from_string(export, "passphrase")
            .await
            .unwrap();
        session.session_id()
    }

    /// A push reads the kept events whose keys are here within its own
    /// time: one whose fetch takes longer is left for the next push or key,
    /// not told by the push's reading after the push is done with. (The
    /// account's own reading of what is kept, when its sync starts or a key
    /// arrives, has no deadline.)
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_kept_events_a_push_reads_keep_to_its_deadline() {
        let (account, active, dir, _log) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": BLOCK_ROOM })))
            } else if path.ends_with("/sync") {
                Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })))
            } else if received.method == "GET"
                && (path.contains("/context/") || path.contains("/event/"))
            {
                let id = path
                    .split('/')
                    .find(|part| part.starts_with('$') || part.starts_with("%24"))
                    .unwrap()
                    .split('?')
                    .next()
                    .unwrap()
                    .replace("%24", "$");
                if id == "$late" {
                    std::thread::sleep(Duration::from_millis(1600));
                }
                let event = pushed_message(&id, id == "$late");
                Some((
                    200,
                    if path.contains("/context/") {
                        json!({
                            "event": event,
                            "events_before": [], "events_after": [], "state": [],
                        })
                    } else {
                        event
                    },
                ))
            } else if received.method == "GET"
                && path.contains("/account_data/chat.dirac.blocked_mentions.v1.")
            {
                Some((200, json!({ "user_id": BLOCK_WRITER, "blocked": false })))
            } else {
                None
            }
        })
        .await;
        let room_id = room_id!("!hall:example.org");
        active.client.join_room_by_id(room_id).await.unwrap();
        // The account's own reading of what is kept, at each start of its
        // sync, stays out of it.
        active.sync.stop().await;
        let session = import_a_room_key(&active, BLOCK_ROOM).await;
        // Its arrival woke the reading of what was kept then: nothing.
        tokio::time::sleep(Duration::from_millis(500)).await;
        let late = OwnedEventId::try_from("$late").unwrap();
        active
            .pushes
            .keep_unread(Kept {
                room_id: room_id.to_owned(),
                event_id: late.clone(),
                shown: true,
                session_id: Some(session),
            })
            .await;
        let (_notifier, told) = notifier(&active);

        let deadline = Instant::now() + Duration::from_millis(1500);
        active
            .read_kept(&pushed(BLOCK_ROOM, "$plain"), deadline)
            .await;
        assert!(Instant::now() <= deadline + Duration::from_millis(100));
        // Its fetch has answered by now.
        tokio::time::sleep(Duration::from_secs(6)).await;
        let told: Vec<_> = told
            .lock()
            .unwrap()
            .iter()
            .map(|n| n.event_id.clone())
            .collect();
        assert!(
            !told.contains(&"$late".to_owned()),
            "told after the push: {told:?}"
        );
        assert!(
            active.pushes.kept(&late).is_some(),
            "left for the next push or key"
        );

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A push whose small sync brings a room new to the notification client
    /// but none of the account's data: that proves nothing of the setting.
    /// The sender was blocked on another device, and the homeserver says
    /// so: the mention is told as an ordinary message (here: not).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_new_room_without_account_data_is_no_proof_of_the_setting() {
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": BLOCK_ROOM })))
            } else if path.ends_with("/sync") && received.body["conn_id"] == "notifications" {
                Some((
                    200,
                    json!({
                        "pos": "1",
                        "rooms": { BLOCK_ROOM: { "initial": true, "timeline": [pushed_message("$mention", true)] } },
                    }),
                ))
            } else if path.ends_with("/sync") {
                Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })))
            } else if received.method == "GET" && path.contains("/context/") {
                let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                Some((
                    200,
                    json!({
                        "event": pushed_message(&id, true),
                        "events_before": [], "events_after": [], "state": [],
                    }),
                ))
            } else if received.method == "GET"
                && path.contains("/account_data/chat.dirac.blocked_mentions.v1.")
            {
                Some((200, json!({ "user_id": BLOCK_WRITER, "blocked": true })))
            } else {
                None
            }
        })
        .await;
        let room_id = room_id!("!hall:example.org");
        active.client.join_room_by_id(room_id).await.unwrap();
        let (_notifier, told) = notifier(&active);

        let outcome = active
            .handle_push(
                &pushed(BLOCK_ROOM, "$mention"),
                Instant::now() + Duration::from_secs(10),
            )
            .await;
        assert_eq!(
            outcome,
            PushOutcome::Nothing,
            "told: {:?}",
            told.lock().unwrap()
        );
        assert_eq!(account_data_asked(&log), 1);

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Two pushes at once: the first one's small sync brings the account's
    /// data, the second one's, sent after it, fails. The sender was blocked
    /// on another device between the two: the second push does not go by
    /// what the first one's sync brought, and its mention is told as an
    /// ordinary message (here: not).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_overlapping_push_s_data_does_not_count_for_a_failed_sync() {
        use std::sync::atomic::{AtomicBool, AtomicUsize};
        let key = super::super::blocked_mentions::event_type_for(BLOCK_WRITER);
        let syncs = Arc::new(AtomicUsize::new(0));
        let refused = Arc::new(AtomicUsize::new(0));
        // Set once the second push is under way: the sender is blocked
        // elsewhere, and the first push's sync has its answer from before.
        let blocked = Arc::new(AtomicBool::new(false));
        let (account, active, dir, log) = crate::account::auth::tests::signed_in({
            let (syncs, refused, blocked) = (syncs.clone(), refused.clone(), blocked.clone());
            move |received| {
                let path = received.path.as_str();
                if received.method == "POST" && path.contains("/join") {
                    Some((200, json!({ "room_id": BLOCK_ROOM })))
                } else if path.ends_with("/sync") && received.body["conn_id"] == "notifications" {
                    // The second push's sync is sent after the first one's
                    // was answered. That one is sent again if it waits long
                    // (`transport::watch_push`), to the same answer.
                    if blocked.load(Ordering::SeqCst) {
                        refused.fetch_add(1, Ordering::SeqCst);
                        return Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })));
                    }
                    let first = syncs.fetch_add(1, Ordering::SeqCst) > 0;
                    let id = if first { "$first" } else { "$warm" };
                    while first && !blocked.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    let entry = json!({ "user_id": BLOCK_WRITER, "blocked": false });
                    let answer = json!({
                        "pos": "1",
                        "rooms": { BLOCK_ROOM: { "initial": true, "timeline": [pushed_message(id, true)] } },
                        "extensions": { "account_data": { "global": [
                            { "type": key, "content": entry },
                        ] } },
                    });
                    Some((200, answer))
                } else if path.ends_with("/sync") {
                    Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })))
                } else if received.method == "GET" && path.contains("/context/") {
                    let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                    Some((
                        200,
                        json!({
                            "event": pushed_message(&id, true),
                            "events_before": [], "events_after": [], "state": [],
                        }),
                    ))
                } else if received.method == "GET" && path.contains("/event/") {
                    let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                    Some((200, pushed_message(&id, true)))
                } else if received.method == "GET"
                    && path.contains("/account_data/chat.dirac.blocked_mentions.v1.")
                {
                    let blocked = blocked.load(Ordering::SeqCst);
                    Some((200, json!({ "user_id": BLOCK_WRITER, "blocked": blocked })))
                } else {
                    None
                }
            }
        })
        .await;
        let room_id = room_id!("!hall:example.org");
        active.client.join_room_by_id(room_id).await.unwrap();
        let (_notifier, told) = notifier(&active);

        // The notification client knows the room from an earlier push.
        let outcome = active
            .handle_push(
                &pushed(BLOCK_ROOM, "$warm"),
                Instant::now() + Duration::from_secs(10),
            )
            .await;
        assert_eq!(outcome, PushOutcome::Notified);

        let first = {
            let active = active.clone();
            tokio::spawn(async move {
                active
                    .handle_push(
                        &pushed(BLOCK_ROOM, "$first"),
                        Instant::now() + Duration::from_secs(10),
                    )
                    .await
            })
        };
        while syncs.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let push = pushed(BLOCK_ROOM, "$second");
        let mut second =
            Box::pin(active.handle_push(&push, Instant::now() + Duration::from_secs(10)));
        tokio::select! {
            _ = &mut second => panic!("the second push did not wait for the first one's sync"),
            () = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
        blocked.store(true, Ordering::SeqCst);
        let second = second.await;
        assert_eq!(first.await.unwrap(), PushOutcome::Notified);
        assert_eq!(
            second,
            PushOutcome::Nothing,
            "told: {:?}",
            told.lock().unwrap()
        );
        assert!(
            refused.load(Ordering::SeqCst) > 0,
            "the second push's sync was sent"
        );
        assert_eq!(account_data_asked(&log), 1, "asked by the second push only");

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
