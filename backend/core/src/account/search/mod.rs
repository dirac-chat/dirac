//! Message search on this device: the index of what the homeserver cannot
//! search for the account, kept by the backend.
//!
//! Every encrypted room's messages go in as the sync brings them, read with
//! this device's keys; what was sent before this device existed is a room's
//! history and goes in only for a room the user picked. A picked room (an
//! unencrypted one too) has its history fetched from the homeserver, page by
//! page from its newest event back to its first, and is kept complete from
//! then on: what a sync skips is fetched back to the newest event the index
//! had. An event this device cannot read yet is kept as it came and read
//! again when its key arrives.
//!
//! Nothing here relies on the SDK's event cache: the index keeps where each
//! room's history got to itself, so an update of the SDK that drops its
//! caches costs the index nothing.
//!
//! On native hosts the index is a SQLite file among the account's stores,
//! run on a thread of its own. On the web the host keeps it, in a worker that
//! can hold the browser's file handle, and is sent the same requests.

mod extract;
mod pace;
mod targets;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::IntoFuture,
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_index::model::{Change, Choice, Head, Job, Op, Progress, Reply, Sealed, SealedRef};
use dirac_protocol::{
    BackendError, ErrorCode,
    search::{
        EmojiAliases, EmojiParams, ForgetRoomParams, IndexState, IndexUnavailable, MessageHit,
        MessageParams, PickRoomParams, ResetIndexParams, SearchFilter, SearchHit, SearchPage,
        SearchParams, SearchStamp, SearchTotal, SetIndexingParams, SuggestKind, SuggestParams,
        Suggestions,
    },
};
use futures_util::StreamExt;
use matrix_sdk::{
    Room, RoomState,
    ruma::{
        OwnedEventId, OwnedUserId,
        api::{Direction, client::message::get_message_events},
        events::{AnySyncTimelineEvent, AnyTimelineEvent},
        serde::Raw,
        time::Instant,
    },
    sleep::sleep,
    sync::RoomUpdates,
};
use serde_json::Value;
#[cfg(not(target_family = "wasm"))]
use tokio::sync::oneshot;
use tokio::sync::{Notify, broadcast, watch};

use self::extract::{ENCRYPTED, change_of, sealed_of};
pub(crate) use self::targets::{MemoryTargets, Pending, Revision, SdkTargets, TargetStore};
use matrix_sdk_base::store::redaction_targets::targets_of_json;

use self::{
    pace::{LARGE_PAGE, PAGE},
    targets::{Target, What},
};
use super::Active;
use crate::{conn::Emitter, error::Result, host::Host, util::raw_value};

/// The file of the index, among the account's stores.
#[cfg(not(target_family = "wasm"))]
pub(crate) const FILE: &str = "search.sqlite3";
/// How long a page of history may take: one try, then the job's own
/// back-off, so that one room's trouble does not hold up the others. The
/// pause between two pages is the homeserver's (`pace`), so that fetching
/// history never crowds out the sync and the user's own requests.
const PAGE_DEADLINE: Duration = Duration::from_secs(60);
/// The least time between two pages of a long read (`Job::is_long`): what
/// syncs skipped in rooms not picked, back to when this device was made,
/// at most 1,200 pages an hour, so that it never weighs on the homeserver
/// however many rooms it covers.
const LONG_PAUSE: Duration = Duration::from_secs(3);
/// How long a Recent Mentions scan waits for a deletion in its room to be
/// applied (`Active::mention_shown`), and how often it looks. A busy index
/// is waited for past it.
#[cfg(not(test))]
const MENTION_SCAN_WAIT: Duration = Duration::from_secs(10);
#[cfg(test)]
const MENTION_SCAN_WAIT: Duration = Duration::from_secs(2);
#[cfg(not(test))]
const MENTION_SCAN_PAUSE: Duration = Duration::from_millis(50);
#[cfg(test)]
const MENTION_SCAN_PAUSE: Duration = Duration::from_millis(5);

/// How long the history fetcher sleeps when it has nothing to do, at most.
const IDLE: Duration = Duration::from_secs(60);
/// How long a key that was asked of the backup is given to arrive.
const BACKUP_WAIT: Duration = Duration::from_secs(2);
/// How often the events that still wait for their keys are tried again, and
/// how many at a time: a try asks the backup for keys it may have.
const RETRY_SEALED_EVERY: Duration = Duration::from_secs(5 * 60);
const RETRY_SEALED: u32 = 100;
/// How long the state stream lets changes gather before it reads the state
/// again.
#[cfg(not(test))]
const STATE_PAUSE: Duration = Duration::from_millis(500);
#[cfg(test)]
const STATE_PAUSE: Duration = Duration::from_millis(20);
/// How often the state is read again while the index is opening, which
/// nothing else announces: the stream says when it is ready.
#[cfg(not(test))]
const OPENING_RECHECK: Duration = Duration::from_secs(2);
#[cfg(test)]
const OPENING_RECHECK: Duration = Duration::from_millis(50);
/// Initial backoff when retrying recovery, old-removal settlement, or forgets.
#[cfg(not(test))]
const RETRY_PAUSE: Duration = Duration::from_secs(1);
#[cfg(test)]
const RETRY_PAUSE: Duration = Duration::from_millis(15);
/// How many syncs' worth of updates wait for the index at most: while the
/// account's choice to index is not known, or the index is slow. What comes
/// beyond them is fetched again for the picked rooms.
const QUEUED_UPDATES: usize = 1000;
/// How long a request to the index's own thread may take at most.
#[cfg(not(target_family = "wasm"))]
const INDEX_ANSWER: Duration = Duration::from_secs(60);

/// Requests that may wait for the native index's thread: past them, a
/// request fails at once (the index is busy) rather than queue without end.
#[cfg(not(target_family = "wasm"))]
const INDEX_QUEUE: usize = 256;
/// How often redactions the index did not take are tried again, while
/// nothing else comes.
const RETRY_REMOVALS: Duration = Duration::from_secs(30);
/// How soon they are tried again after an index that was only busy, or not
/// open yet: twice as long each time, up to `RETRY_BUSY_MOST`. Their rooms
/// are withheld until then.
const RETRY_BUSY: Duration = Duration::from_millis(250);
const RETRY_BUSY_MOST: Duration = Duration::from_secs(5);
/// How many redaction targets are applied in one request.
const TARGETS_BATCH: usize = 500;
/// How many times a read is tried when what it may show changed while it
/// ran: past them it answers busy.
/// How long a redaction whose answer said nothing keeps its room
/// withheld, unless something says more (`unknown_answers`).
const UNKNOWN_ANSWER: Duration = Duration::from_secs(600);
const GATE_TRIES: usize = 3;
/// How long a key that arrived counts as recent: a sealed event of its
/// session written within it is read again at once.
const RECENT_KEYS: Duration = Duration::from_secs(10 * 60);
/// How many sealed events of the sessions whose keys arrived are read again
/// at a time.
const SEALED_PAGE: u32 = 200;

use crate::util::now_ms;

/// How long a room whose history failed `failures` times in a row waits
/// before the next try: half a minute, doubling up to an hour.
fn backoff(failures: u32) -> u64 {
    let base: u64 = 30_000;
    base.saturating_mul(1 << failures.saturating_sub(1).min(7))
        .min(3_600_000)
}

/// Why a page of history could not be fetched, and how long the homeserver
/// asked to wait before the next try, where it said.
struct FetchFailure {
    message: String,
    wait_ms: Option<u64>,
    /// The homeserver limited the rate (429, `M_LIMIT_EXCEEDED`): it is
    /// asked for no history at all until the wait is over.
    limited: bool,
    /// The homeserver, or something in front of it, refused the request
    /// itself (400), or handed out the same page again: asked for again
    /// as it is, it will most likely be refused again.
    refused: bool,
    /// No answer came (none in time, or the connection dropped), or the
    /// homeserver was not up to the request (502, 503, 504, 520 to 524):
    /// it may still be at work on it, and is given longer and longer
    /// pauses (`pace`).
    unanswered: bool,
}

impl From<String> for FetchFailure {
    fn from(message: String) -> Self {
        Self {
            message,
            wait_ms: None,
            limited: false,
            refused: false,
            unanswered: false,
        }
    }
}

/// Whether a homeserver that answered `status` was not up to the request
/// (see `FetchFailure::unanswered`).
fn not_up_to_it(status: Option<u16>) -> bool {
    matches!(status, Some(502 | 503 | 504 | 520..=524))
}

/// When a page the homeserver refused (`FetchFailure::refused`) is asked
/// for again: sooner than another failure's, five seconds doubling up to
/// forty, as it costs one answer, and a few refusals in a row start its
/// job again from the room's newest event (`Op::JobFailed`).
fn refused_retry_at(now: u64, failures: u32, wait_ms: Option<u64>) -> u64 {
    let pause = 5_000u64 << failures.saturating_sub(1).min(3);
    now + pause.max(wait_ms.unwrap_or(0))
}

/// Holds every history request back while the homeserver limits the rate:
/// a limit is the homeserver's, not one room's, and the next room asked
/// would only be limited too.
#[derive(Debug, Default)]
struct Hold {
    /// Until when no page is asked for.
    until: u64,
    /// Limits in a row, for the back-off when the homeserver gives no wait.
    limits: u32,
}

impl Hold {
    /// Takes the outcome of a page: a limit holds everything until the
    /// homeserver's wait, or the back-off when it gives none or a shorter
    /// one, is over; any answer that is no limit ends the run of them.
    fn after(&mut self, now: u64, failure: Option<&FetchFailure>) {
        match failure {
            Some(failure) if failure.limited => {
                self.limits += 1;
                self.until = self.until.max(retry_at(now, self.limits, failure.wait_ms));
            }
            _ => self.limits = 0,
        }
    }

    /// How long the next request waits at `now`.
    fn left(&self, now: u64) -> Option<Duration> {
        (self.until > now).then(|| Duration::from_millis(self.until - now))
    }
}

/// The holds of this process, by homeserver: every account signed in to one
/// homeserver here waits out its limit together, as one client to it.
static HOLDS: std::sync::LazyLock<Mutex<HashMap<String, Hold>>> =
    std::sync::LazyLock::new(Default::default);

/// How long a history request to `server` waits at `now` (see [`Hold`]).
fn held(server: &str, now: u64) -> Option<Duration> {
    HOLDS
        .lock()
        .unwrap()
        .get(server)
        .and_then(|hold| hold.left(now))
}

/// Takes the outcome of a page asked of `server` (see [`Hold::after`]).
fn hold_after(server: &str, now: u64, failure: Option<&FetchFailure>) {
    let mut holds = HOLDS.lock().unwrap();
    let hold = holds.entry(server.to_owned()).or_default();
    hold.after(now, failure);
    if hold.limits == 0 && hold.left(now).is_none() {
        holds.remove(server);
    }
}

/// When a room whose history failed `failures` times in a row is tried
/// again: after its back-off, or after the wait the homeserver asked for
/// when that is longer.
fn retry_at(now: u64, failures: u32, wait_ms: Option<u64>) -> u64 {
    now + backoff(failures).max(wait_ms.unwrap_or(0))
}

/// Why a request to the index failed.
#[derive(Debug)]
pub(super) enum IndexError {
    /// There is no index here.
    Unavailable(IndexUnavailable),
    Failed(String),
}

impl From<IndexError> for BackendError {
    fn from(error: IndexError) -> Self {
        match error {
            IndexError::Unavailable(IndexUnavailable::NoStorage) => BackendError::new(
                ErrorCode::Unsupported,
                "this device cannot keep a search index",
            ),
            IndexError::Unavailable(IndexUnavailable::Opening) => BackendError::new(
                ErrorCode::Storage,
                "the search index is starting again; try again in a moment",
            ),
            IndexError::Unavailable(IndexUnavailable::Busy) => BackendError::new(
                ErrorCode::Storage,
                "the search index is busy; try again in a moment",
            ),
            IndexError::Unavailable(IndexUnavailable::Newer) => BackendError::new(
                ErrorCode::Storage,
                "the search index was made by a newer version of the app, which this one \
                 cannot read",
            ),
            IndexError::Unavailable(IndexUnavailable::Unreadable) => BackendError::new(
                ErrorCode::Storage,
                "the search index on this device cannot be read",
            ),
            IndexError::Unavailable(_) => {
                BackendError::new(ErrorCode::Storage, "the search index could not be opened")
            }
            IndexError::Failed(message) => {
                BackendError::new(ErrorCode::Storage, format!("search index: {message}"))
            }
        }
    }
}

#[cfg(not(target_family = "wasm"))]
type Queued = (Op, oneshot::Sender<std::result::Result<Reply, String>>);

/// Where requests to the index go.
enum Transport {
    /// A thread of the backend's own that holds the database.
    #[cfg(not(target_family = "wasm"))]
    Thread {
        requests: Mutex<Option<std::sync::mpsc::SyncSender<Queued>>>,
        /// Told when the thread has closed the database.
        closed: Mutex<Option<oneshot::Receiver<()>>>,
        /// Set when the database could not be opened.
        failed: Arc<Mutex<Option<String>>>,
        /// The index file, and whose it is: for a thread made again.
        path: std::path::PathBuf,
        owner: String,
        /// What the file is encrypted with (`Host::store_key`).
        key: Option<crate::store_key::StoreKey>,
    },
    /// The host keeps the index.
    Host {
        host: Arc<dyn Host>,
        /// The login's store location: the index is that login's, never
        /// the slot's (see `Host::search_index`).
        location: String,
        /// The account the index is for (see [`owner_of`]).
        owner: String,
        previous: Option<String>,
        /// Whether the index is known to be this account's (`Op::Claim`);
        /// nothing else is asked of it before.
        claimed: tokio::sync::Mutex<bool>,
    },
    /// This host cannot keep one.
    #[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
    None,
}

/// Makes the folder of the index file at `path`, and the file, readable by
/// the user alone, as the saved key exports are. SQLite gives the journals
/// it makes the file's mode.
#[cfg(not(target_family = "wasm"))]
fn private_index(path: &std::path::Path) -> std::io::Result<()> {
    let mut folder = std::fs::DirBuilder::new();
    folder.recursive(true);
    let Some(dir) = path.parent() else {
        return Ok(());
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
        folder.mode(0o700);
        folder.create(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(path)?;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        // Journals left by a version that did not do this.
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut journal = path.as_os_str().to_owned();
            journal.push(suffix);
            match std::fs::set_permissions(&journal, std::fs::Permissions::from_mode(0o600)) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
        }
        Ok(())
    }
    #[cfg(not(unix))]
    folder.create(dir)
}

/// Starts the thread that holds the index at `path` for `owner`, deleting
/// what is there first with `fresh`; `failed` says why it could not be
/// opened. Its requests, and a word once it closed the database.
#[cfg(not(target_family = "wasm"))]
fn index_thread(
    path: std::path::PathBuf,
    owner: String,
    fresh: bool,
    failed: Arc<Mutex<Option<String>>>,
    previous: Option<String>,
    key: Option<crate::store_key::StoreKey>,
) -> std::io::Result<(std::sync::mpsc::SyncSender<Queued>, oneshot::Receiver<()>)> {
    #[cfg(test)]
    if FAIL_SPAWN.lock().unwrap().contains(&path) {
        return Err(std::io::Error::other("the thread could not be started"));
    }
    let (requests, received) = std::sync::mpsc::sync_channel::<Queued>(INDEX_QUEUE);
    let (closed_tx, closed) = oneshot::channel();
    std::thread::Builder::new()
        .name("search-index".to_owned())
        .stack_size(1024 * 1024)
        .spawn(move || {
            let mut opened = if fresh {
                remove_index_files(&path).map_err(|e| e.to_string())
            } else {
                Ok(())
            }
            .and_then(|()| {
                open_owned_with_previous(&path, &owner, previous.as_deref(), key.as_ref())
            });
            if matches!(&opened, Err(error) if error.contains(dirac_index::UNREADABLE)) {
                std::thread::sleep(UNREADABLE_RETRY);
                opened = open_owned_with_previous(&path, &owner, previous.as_deref(), key.as_ref());
            }
            match opened {
                Ok(mut index) => {
                    let mut dirty = false;
                    loop {
                        let next = if dirty {
                            match received.recv_timeout(IDLE) {
                                Ok(item) => item,
                                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                                    index.shrink_memory();
                                    dirty = false;
                                    continue;
                                }
                                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                        } else {
                            match received.recv() {
                                Ok(item) => item,
                                Err(_) => break,
                            }
                        };
                        let (op, reply) = next;
                        // Its caller stopped waiting, and took it as failed:
                        // it is not run later behind its back. (Closing is
                        // run whatever happens.)
                        if reply.is_closed() && !matches!(op, Op::Close) {
                            continue;
                        }
                        let _ = reply.send(index.handle(op).map_err(|e| e.to_string()));
                        dirty = true;
                    }
                    if let Err(error) = index.tidy() {
                        tracing::warn!(%error, "could not tidy the search index");
                    }
                }
                Err(error) => {
                    tracing::error!(%error, "could not open the search index");
                    *failed.lock().unwrap() = Some(error.clone());
                    for (_, reply) in received {
                        let _ = reply.send(Err(error.clone()));
                    }
                }
            }
            let _ = closed_tx.send(());
        })?;
    Ok((requests, closed))
}

/// For tests: the index files whose thread cannot be started, one for each
/// test that wants it, so that tests running at once leave each other's.
#[cfg(all(test, not(target_family = "wasm")))]
static FAIL_SPAWN: Mutex<Vec<std::path::PathBuf>> = Mutex::new(Vec::new());

/// Why an index could not be opened, from the error its opening gave.
#[cfg(not(target_family = "wasm"))]
fn unopenable(error: &str) -> IndexUnavailable {
    if error.contains(dirac_index::NEWER) {
        IndexUnavailable::Newer
    } else if error.contains(dirac_index::UNREADABLE) {
        IndexUnavailable::Unreadable
    } else {
        IndexUnavailable::Failed
    }
}

/// How long the index's thread waits before it reads a file again that it
/// could not read: only one that cannot be read twice is told so.
#[cfg(all(not(test), not(target_family = "wasm")))]
const UNREADABLE_RETRY: Duration = Duration::from_millis(250);
#[cfg(all(test, not(target_family = "wasm")))]
const UNREADABLE_RETRY: Duration = Duration::from_millis(10);

/// Opens the index at `path` for `owner`, made private to the user. One
/// that is not `owner`'s is deleted unread and made again.
#[cfg(all(test, not(target_family = "wasm")))]
fn open_owned(
    path: &std::path::Path,
    owner: &str,
) -> std::result::Result<dirac_index::Index, String> {
    open_owned_with_previous(path, owner, None, None)
}

#[cfg(not(target_family = "wasm"))]
fn open_owned_with_previous(
    path: &std::path::Path,
    owner: &str,
    previous: Option<&str>,
    key: Option<&crate::store_key::StoreKey>,
) -> std::result::Result<dirac_index::Index, String> {
    let key = key.map(|key| key.search_index());
    let open = || -> std::result::Result<dirac_index::Index, String> {
        private_index(path).map_err(|e| e.to_string())?;
        dirac_index::Index::open_keyed(path, dirac_index::Journal::Wal, key.as_deref())
            .map_err(|e| e.to_string())
    };
    let mut index = open()?;
    if index.claim(owner).map_err(|e| e.to_string())? {
        return Ok(index);
    }
    if let Some(previous) = previous {
        return match index.handle(Op::Rebind {
            previous: previous.to_owned(),
            owner: owner.to_owned(),
        }) {
            Ok(Reply::Owned(true)) => Ok(index),
            Ok(_) => Err("the previous search index owner did not match".to_owned()),
            Err(error) => Err(error.to_string()),
        };
    }
    tracing::info!("deleting a search index another account left");
    drop(index);
    remove_index_files(path).map_err(|e| e.to_string())?;
    index = open()?;
    if index.claim(owner).map_err(|e| e.to_string())? {
        Ok(index)
    } else {
        Err("the index of another account could not be deleted".to_owned())
    }
}

/// Deletes the index file at `path` and its journals, where they are.
#[cfg(not(target_family = "wasm"))]
fn remove_index_files(path: &std::path::Path) -> std::io::Result<()> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let mut file = path.as_os_str().to_owned();
        file.push(suffix);
        match std::fs::remove_file(file) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
    }
    Ok(())
}

/// The index of one account.
pub(crate) struct SearchIndex {
    transport: Transport,
    /// Bumped whenever the index changed, for the state stream.
    changed: watch::Sender<u64>,
    /// Invalidates saved room status after an explicit deletion or reset.
    status_epoch: std::sync::atomic::AtomicU64,
    /// Wakes the history fetcher.
    wake: Notify,
    /// Whether indexing is on, as the index says.
    enabled: watch::Sender<bool>,
    /// Whether a choice to index or not was made for the account. Until it
    /// is, nothing is written: what the sync brings waits.
    settled: watch::Sender<bool>,
    /// Messages sent before this time are the history of their room, and
    /// go in only for a room picked for it: when this device came to be,
    /// or, while that is unknown, when the live feed started.
    cutoff: Mutex<Option<u64>>,
    /// The rooms picked for their history.
    picked: Mutex<HashSet<String>>,
    /// The rooms the index has as left (`Op::Closed`): a sync that has the
    /// account in one opens it again (`Op::Apply::joined`).
    closed: Mutex<HashSet<String>>,
    /// The latest cut (`Op::Cuts`) this backend knows of: what is read
    /// from now on is written under it.
    cuts: std::sync::atomic::AtomicU64,
    /// The choice to index the app handed this run (`onlyIfUnset`), for an
    /// index made again.
    handed: Mutex<Option<bool>>,
    /// The redactions the index has not applied yet (`targets.rs`).
    targets: Arc<dyn TargetStore>,
    /// See `targets::Revision`.
    revision: Arc<Revision>,
    /// Names this run of the account: a reply of another run is not shown.
    session: String,
    /// The account's choice to index as the index counts it (`Op::Choice`),
    /// once read: what the sync brings is written under it.
    choice: Mutex<Option<u64>>,
    /// The account's client, whose state store kept the removals of an
    /// earlier version.
    store: Option<matrix_sdk::Client>,
    /// The Megolm sessions whose keys arrived lately, and when: a sealed
    /// event of one written after its key came is read again at once
    /// (`keys`).
    recent_keys: Mutex<HashMap<String, u64>>,
    /// Sessions of sealed events written after their keys came.
    unseal_sessions: Mutex<HashSet<String>>,
    /// Wakes `keys` for `unseal_sessions`.
    unseal_now: Notify,
    /// The rooms of which something the sync brought, or skipped, could not
    /// be written: they are read again from their newest event back to
    /// their head, which does not move until that is recorded
    /// (`fill_missed`).
    missed: Mutex<HashSet<String>>,
    /// For tests: the event whose look-up in the SDK's event store fails
    /// (`Active::redacted_in_sdk`).
    #[cfg(test)]
    failing_lookup: Mutex<Option<String>>,
    /// For tests: writing down redactions fails (`record_targets`).
    #[cfg(test)]
    pub(crate) failing_record: std::sync::atomic::AtomicBool,
    /// For tests: how many times the send queue's redactions were told
    /// known (`Active::search_queue_known`).
    #[cfg(test)]
    queue_told: std::sync::atomic::AtomicUsize,
    /// For tests: the step of a page of history (`fetch`) where the app
    /// stops, and what is told once it got there.
    #[cfg(test)]
    stop_fetch_at: Mutex<Option<(&'static str, Arc<Notify>)>>,
    /// For tests: held, the drainer applies nothing (`drain_targets`).
    /// The rooms whose lost pages or fetches a stop left are not found
    /// again yet (`recover`), with how many: `None` until they were read.
    /// What such a page said was deleted is not known yet, so a copy of
    /// one of their events is not known to be undeleted.
    lost_rooms: Mutex<Option<HashMap<String, usize>>>,
    /// Counts the user's choices to index or not: a read of the index's
    /// state begun before one is older than it, and is not taken (`load`).
    choices: std::sync::atomic::AtomicU64,
    /// Held while whether indexing is on is checked and published (`load`,
    /// a choice of the user's), so that the two never cross.
    publishing: tokio::sync::Mutex<()>,
    /// Whether the index is taking the deletions that wait, or is asked
    /// again for them soon as it was only busy (`drain_targets`): their
    /// rooms are withheld for a while, not for as long as it is broken.
    applying: std::sync::atomic::AtomicBool,
    #[cfg(test)]
    drain_held: tokio::sync::RwLock<()>,
    /// For tests: a reader (`Active::as_known_here`) tells the first and
    /// waits for the second between its two look-ups.
    #[cfg(test)]
    known_between: Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
    /// For tests: a read of the index's state (`load`) tells the first and
    /// waits for the second between its check and what it publishes.
    #[cfg(test)]
    state_between: Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
    /// For tests: the index's look-up of what it knows deleted fails.
    #[cfg(test)]
    pub(crate) tombstones_fail: std::sync::atomic::AtomicBool,
    /// For tests: why the index answers no deletion, if it does not.
    #[cfg(test)]
    removals_fail: Mutex<Option<IndexUnavailable>>,
}

/// How far the redaction targets waiting were applied
/// (`SearchIndex::drain_targets`).
enum Drained {
    /// None waits any more.
    All,
    /// The index is busy, or not open yet: it takes the rest soon.
    Busy,
    /// Not all, for a reason that may last.
    Failed,
}

/// Who an index is for: the account's user ID and this device. A login
/// on the slot of an account that was removed, or a new login of the same
/// user, is someone else, and the index it finds is deleted unread.
pub(crate) fn owner_of(client: &matrix_sdk::Client) -> String {
    format!(
        "{} {}",
        client.user_id().map(|id| id.as_str()).unwrap_or_default(),
        client.device_id().map(|id| id.as_str()).unwrap_or_default()
    )
}

impl SearchIndex {
    /// Opens the index of one login, for `owner`, at `location`, the
    /// login's stores. The native index opens on its own thread; the web
    /// host checks ownership before the browser worker opens its index.
    #[cfg(test)]
    pub(crate) fn open(
        host: &Arc<dyn Host>,
        location: &str,
        owner: String,
        fresh: bool,
        store: Option<matrix_sdk::Client>,
    ) -> Arc<Self> {
        Self::open_with_previous(host, location, owner, fresh, store, None)
    }

    pub(crate) fn open_with_previous(
        host: &Arc<dyn Host>,
        location: &str,
        owner: String,
        fresh: bool,
        store: Option<matrix_sdk::Client>,
        previous: Option<String>,
    ) -> Arc<Self> {
        let transport = if host.keeps_search_index() {
            Transport::Host {
                host: host.clone(),
                location: location.to_owned(),
                owner,
                previous,
                claimed: tokio::sync::Mutex::new(false),
            }
        } else {
            Self::own_transport(location, owner, fresh, previous, host)
        };
        Self::with_transport(transport, store)
    }

    fn with_transport(transport: Transport, store: Option<matrix_sdk::Client>) -> Arc<Self> {
        let revision = Arc::new(Revision::new());
        let targets: Arc<dyn TargetStore> = match &store {
            Some(client) => Arc::new(SdkTargets::new(revision.clone(), client.clone())),
            None => Arc::new(MemoryTargets::new(revision.clone())),
        };
        Arc::new(Self {
            transport,
            changed: watch::channel(0).0,
            status_epoch: std::sync::atomic::AtomicU64::new(0),
            wake: Notify::new(),
            enabled: watch::channel(true).0,
            settled: watch::channel(false).0,
            cutoff: Mutex::new(None),
            picked: Mutex::new(HashSet::new()),
            closed: Mutex::new(HashSet::new()),
            cuts: std::sync::atomic::AtomicU64::new(0),
            handed: Mutex::new(None),
            targets,
            revision,
            session: format!("{:016x}", targets::rand_u64()),
            choice: Mutex::new(None),
            store,
            recent_keys: Mutex::default(),
            unseal_sessions: Mutex::default(),
            unseal_now: Notify::new(),
            missed: Mutex::default(),
            #[cfg(test)]
            failing_lookup: Mutex::new(None),
            #[cfg(test)]
            failing_record: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            queue_told: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            stop_fetch_at: Mutex::new(None),
            lost_rooms: Mutex::new(None),
            choices: std::sync::atomic::AtomicU64::new(0),
            publishing: tokio::sync::Mutex::new(()),
            applying: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            drain_held: tokio::sync::RwLock::new(()),
            #[cfg(test)]
            known_between: Mutex::new(None),
            #[cfg(test)]
            state_between: Mutex::new(None),
            #[cfg(test)]
            tombstones_fail: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            removals_fail: Mutex::new(None),
        })
    }

    /// For tests: a page of history (`fetch`) that gets to `step` goes no
    /// further, as when the app stops there.
    #[cfg(test)]
    async fn fetch_step(&self, step: &'static str) {
        let stop = self.stop_fetch_at.lock().unwrap().clone();
        if let Some((at, reached)) = stop
            && at == step
        {
            reached.notify_one();
            std::future::pending::<()>().await;
        }
    }

    /// For tests: whether writing a page's targets fails here (the step
    /// `failed`), as a store that refuses the write does.
    #[cfg(test)]
    fn fetch_write_fails(&self) -> bool {
        let stop = self.stop_fetch_at.lock().unwrap().clone();
        match stop {
            Some(("failed", reached)) => {
                reached.notify_one();
                true
            }
            _ => false,
        }
    }

    #[cfg(not(target_family = "wasm"))]
    fn own_transport(
        location: &str,
        owner: String,
        fresh: bool,
        previous: Option<String>,
        host: &Arc<dyn Host>,
    ) -> Transport {
        let path = std::path::PathBuf::from(location).join(FILE);
        let failed = Arc::new(Mutex::new(None));
        let key = host.store_key();
        match index_thread(
            path.clone(),
            owner.clone(),
            fresh,
            failed.clone(),
            previous,
            key.clone(),
        ) {
            Ok((requests, closed)) => Transport::Thread {
                requests: Mutex::new(Some(requests)),
                closed: Mutex::new(Some(closed)),
                failed,
                path,
                owner,
                key,
            },
            // Not "no storage": an index may be on disk, which is neither
            // read nor taken as absent. A reset starts it again.
            Err(error) => {
                tracing::error!(%error, "could not start the search index");
                *failed.lock().unwrap() = Some(error.to_string());
                Transport::Thread {
                    requests: Mutex::new(None),
                    closed: Mutex::new(None),
                    failed,
                    path,
                    owner,
                    key,
                }
            }
        }
    }

    /// Deletes an index that cannot be opened, and starts a new one in its
    /// place: for a reset, which needs no index to read.
    async fn recreate(&self) -> std::result::Result<(), IndexError> {
        match &self.transport {
            #[cfg(not(target_family = "wasm"))]
            Transport::Thread {
                requests,
                closed,
                failed,
                path,
                owner,
                key,
            } => {
                requests.lock().unwrap().take();
                let closed_rx = closed.lock().unwrap().take();
                if let Some(closed_rx) = closed_rx
                    && matrix_sdk::timeout::timeout(closed_rx, Duration::from_secs(5))
                        .await
                        .is_err()
                {
                    return Err(IndexError::Failed(
                        "the search index did not close in time".to_owned(),
                    ));
                }
                *failed.lock().unwrap() = None;
                let (new_requests, new_closed) = index_thread(
                    path.clone(),
                    owner.clone(),
                    true,
                    failed.clone(),
                    None,
                    key.clone(),
                )
                .map_err(|e| IndexError::Failed(e.to_string()))?;
                *requests.lock().unwrap() = Some(new_requests);
                *closed.lock().unwrap() = Some(new_closed);
            }
            Transport::Host {
                host,
                location,
                claimed,
                ..
            } => {
                let mut claimed = claimed.lock().await;
                host.clear_search_index(location)
                    .await
                    .map_err(|e| match e {
                        crate::host::IndexFailure::Unavailable(why) => IndexError::Unavailable(why),
                        crate::host::IndexFailure::Failed(message) => IndexError::Failed(message),
                    })?;
                *claimed = false;
            }
            Transport::None => return Err(IndexError::Unavailable(IndexUnavailable::NoStorage)),
        }
        self.status_epoch
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.changed.send_modify(|n| *n += 1);
        Ok(())
    }

    /// For tests: the index's thread ends, and another is started for the
    /// same file, as at the next start of the app; one that cannot be
    /// started leaves the index failed, as `own_transport` does.
    #[cfg(all(test, not(target_family = "wasm")))]
    async fn start_again_for_tests(&self) {
        let Transport::Thread {
            requests,
            closed,
            failed,
            path,
            owner,
            key,
        } = &self.transport
        else {
            panic!("not an index of its own");
        };
        let _ = self.run(Op::Close).await;
        requests.lock().unwrap().take();
        let ended = closed.lock().unwrap().take();
        if let Some(ended) = ended {
            let _ = ended.await;
        }
        *failed.lock().unwrap() = None;
        match index_thread(
            path.clone(),
            owner.clone(),
            false,
            failed.clone(),
            None,
            key.clone(),
        ) {
            Ok((new_requests, new_closed)) => {
                *requests.lock().unwrap() = Some(new_requests);
                *closed.lock().unwrap() = Some(new_closed);
            }
            Err(error) => *failed.lock().unwrap() = Some(error.to_string()),
        }
    }

    #[cfg(target_family = "wasm")]
    fn own_transport(
        _location: &str,
        _owner: String,
        _fresh: bool,
        _previous: Option<String>,
        _host: &Arc<dyn Host>,
    ) -> Transport {
        Transport::None
    }

    /// Answers one request.
    pub(super) async fn run(&self, op: Op) -> std::result::Result<Reply, IndexError> {
        #[cfg(test)]
        if let (Op::Remove { .. }, Some(why)) = (&op, *self.removals_fail.lock().unwrap()) {
            return Err(IndexError::Unavailable(why));
        }
        match &self.transport {
            #[cfg(not(target_family = "wasm"))]
            Transport::Thread {
                requests, failed, ..
            } => {
                if let Some(error) = failed.lock().unwrap().as_deref() {
                    return Err(IndexError::Unavailable(unopenable(error)));
                }
                let (tx, rx) = oneshot::channel();
                // Whether it was sent; `Some(false)` when the queue is full.
                let sent = requests.lock().unwrap().as_ref().map(|requests| {
                    match requests.try_send((op, tx)) {
                        Ok(()) => Some(true),
                        Err(std::sync::mpsc::TrySendError::Full(_)) => Some(false),
                        Err(std::sync::mpsc::TrySendError::Disconnected(_)) => None,
                    }
                });
                match sent.flatten() {
                    Some(true) => {}
                    // Not a failure: the state says so until the queue
                    // drained (`search_index_stream`).
                    Some(false) => return Err(IndexError::Unavailable(IndexUnavailable::Busy)),
                    None => return Err(IndexError::Failed("the index is closed".to_owned())),
                }
                // The thread answers in order; one stuck on a request is not
                // waited for without end.
                match matrix_sdk::timeout::timeout(rx, INDEX_ANSWER).await {
                    // A request that waited for the index to open is told
                    // why it did not, as every later one is.
                    Ok(Ok(reply)) => {
                        reply.map_err(|message| match failed.lock().unwrap().as_deref() {
                            Some(error) => IndexError::Unavailable(unopenable(error)),
                            None => IndexError::Failed(message),
                        })
                    }
                    Ok(Err(_)) => Err(IndexError::Failed("the index is closed".to_owned())),
                    // Behind a slow request, not broken: it answers again
                    // once that one is done.
                    Err(_) => Err(IndexError::Unavailable(IndexUnavailable::Busy)),
                }
            }
            Transport::Host {
                host,
                location,
                owner,
                previous,
                claimed,
            } => {
                let failure = |e| match e {
                    crate::host::IndexFailure::Unavailable(why) => IndexError::Unavailable(why),
                    crate::host::IndexFailure::Failed(message) => IndexError::Failed(message),
                };
                let claim = || async {
                    let op = Op::Claim {
                        owner: owner.clone(),
                    };
                    match host.search_index(location, op).await.map_err(failure)? {
                        Reply::Owned(owned) => Ok(owned),
                        _ => Err(IndexError::Failed(
                            "the index answered something else".to_owned(),
                        )),
                    }
                };
                {
                    let mut claimed = claimed.lock().await;
                    if !*claimed {
                        let legacy_fresh = match &self.store {
                            Some(client) => client
                                .state_store()
                                .get_custom_value(LEGACY_FRESH)
                                .await
                                .map_err(|error| IndexError::Failed(error.to_string()))?
                                .is_some(),
                            None => false,
                        };
                        if let Some(previous) = previous {
                            if !claim().await?
                                && !matches!(
                                    host.search_index(
                                        location,
                                        Op::Rebind {
                                            previous: previous.clone(),
                                            owner: owner.clone(),
                                        }
                                    )
                                    .await
                                    .map_err(failure)?,
                                    Reply::Owned(true)
                                )
                            {
                                return Err(IndexError::Failed(
                                    "the previous search index owner did not match".to_owned(),
                                ));
                            }
                        } else if legacy_fresh || !claim().await? {
                            tracing::info!("deleting what the slot's search index held");
                            host.clear_search_index(location).await.map_err(failure)?;
                            if !claim().await? {
                                return Err(IndexError::Failed(
                                    "the index of another account could not be deleted".to_owned(),
                                ));
                            }
                        }
                        if legacy_fresh
                            && let Some(client) = &self.store
                            && let Err(error) =
                                client.state_store().remove_custom_value(LEGACY_FRESH).await
                        {
                            tracing::warn!(%error, "could not record that the search index was cleared");
                        }
                        *claimed = true;
                    }
                }
                host.search_index(location, op).await.map_err(failure)
            }
            Transport::None => Err(IndexError::Unavailable(IndexUnavailable::NoStorage)),
        }
    }

    /// Runs a request that changes the index.
    async fn change(&self, op: Op) -> std::result::Result<Reply, IndexError> {
        let clears_status = matches!(op, Op::Forget { .. } | Op::Reset { .. });
        let cuts = matches!(
            op,
            Op::Leave { .. } | Op::Forget { .. } | Op::Reset { .. } | Op::Reopen { .. }
        );
        let reply = self.run(op).await;
        // A timed-out write may still have deleted data in the index.
        if clears_status {
            self.status_epoch
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        if cuts && let Ok(Reply::Count(cut)) = &reply {
            self.cuts
                .fetch_max(*cut, std::sync::atomic::Ordering::SeqCst);
        }
        self.changed.send_modify(|n| *n += 1);
        reply
    }

    /// The cut what is read now is written under (`Op::Apply::seen`).
    pub(super) fn seen(&self) -> u64 {
        self.cuts.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Reads what the rest of the backend keeps of the index: whether it is
    /// on, and the rooms picked.
    async fn load(&self) {
        // A choice the user made while this read was on its way is newer
        // than what it answers: the answer does not replace it.
        let choices = self.choices.load(std::sync::atomic::Ordering::SeqCst);
        let unchanged = || self.choices.load(std::sync::atomic::Ordering::SeqCst) == choices;
        if let Ok(Reply::State(state)) = self.run(Op::State).await {
            // Checked and published under the lock a choice publishes
            // under: a choice made after the check publishes after this.
            let _publishing = self.publishing.lock().await;
            if unchanged() {
                #[cfg(test)]
                {
                    let between = self.state_between.lock().unwrap().take();
                    if let Some((reached, resume)) = between {
                        reached.notify_one();
                        resume.notified().await;
                    }
                }
                self.enabled.send_replace(state.enabled);
                self.settled.send_replace(state.settled);
            }
        }
        if let Ok(Reply::Rooms(rooms)) = self.run(Op::Picked).await {
            *self.picked.lock().unwrap() = rooms.into_iter().collect();
        }
        self.load_closed().await;
        if let Ok(Reply::Count(cut)) = self.run(Op::Cuts).await {
            self.cuts
                .fetch_max(cut, std::sync::atomic::Ordering::SeqCst);
        }
        self.load_choice().await;
    }

    /// Reads which rooms the index has as left.
    async fn load_closed(&self) {
        if let Ok(Reply::Rooms(rooms)) = self.run(Op::Closed).await {
            *self.closed.lock().unwrap() = rooms.into_iter().collect();
        }
    }

    /// Reads the account's choice to index as the index counts it. Until it
    /// is read, what the sync brings is written as read under no known
    /// choice, which the index takes only while the choice did not change.
    async fn load_choice(&self) {
        let choices = self.choices.load(std::sync::atomic::Ordering::SeqCst);
        let choice = match self.run(Op::Choice).await {
            Ok(Reply::Count(choice)) => Some(choice),
            _ => None,
        };
        // Read before a newer choice was made: that one reads its own.
        // Checked under the lock it is set under, so that a read that
        // passed the check is never set after that newer one.
        let mut kept = self.choice.lock().unwrap();
        if self.choices.load(std::sync::atomic::Ordering::SeqCst) == choices {
            *kept = choice;
        }
    }

    /// The choice what the sync brings now is read under.
    fn choice_now(&self) -> Choice {
        match *self.choice.lock().unwrap() {
            Some(choice) => Choice::Known(choice),
            None => Choice::Unknown,
        }
    }

    /// For tests elsewhere in the crate.
    #[cfg(test)]
    pub(crate) fn targets_for_tests(&self) -> &dyn TargetStore {
        self.targets.as_ref()
    }

    /// For tests: waits until the send queue's redactions were told known
    /// at the account's start.
    #[cfg(test)]
    pub(crate) async fn queue_told_for_tests(&self) {
        while self.queue_told.load(std::sync::atomic::Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// What the drainer and the send queue do at the start: the targets
    /// kept are read and the queue's told, so reads are answered.
    #[cfg(test)]
    pub(crate) async fn known_for_tests(&self) {
        self.targets.load().await.unwrap();
        self.targets.queue_known().await.unwrap();
    }

    /// The revision a read is stamped with (`targets::Revision`).
    fn revision(&self) -> u64 {
        self.revision.narrowings()
    }

    /// Withholds `room_id` from now on, until its text was applied: the
    /// index saw its last read as it was.
    pub(crate) fn narrowed(&self) {
        self.revision.bump();
        self.changed.send_modify(|n| *n += 1);
    }

    /// Records the targets among `changes` (`targets.rs`), every room at
    /// once, and wakes the drainer: a failure to write them down is logged,
    /// and they stay counted, and their rooms withheld, for this run.
    /// Whether the redactions are written down (or there were none).
    async fn record_targets(&self, changes: &[Change]) -> bool {
        let mut rooms: HashMap<&str, Vec<String>> = HashMap::new();
        for change in changes {
            if let Change::Redaction { room_id, event_id } = change {
                rooms.entry(room_id).or_default().push(event_id.clone());
            }
        }
        if rooms.is_empty() {
            return true;
        }
        let batch: Vec<(String, Vec<String>)> = rooms
            .into_iter()
            .map(|(room_id, event_ids)| (room_id.to_owned(), event_ids))
            .collect();
        #[cfg(test)]
        if self
            .failing_record
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return false;
        }
        if let Err(error) = self.targets.record_many(&batch).await {
            tracing::error!(%error, "could not write down redactions for the search index");
            return false;
        }
        true
    }

    pub(super) fn is_enabled(&self) -> bool {
        *self.enabled.borrow()
    }

    /// Whether the account indexes: its choice is known, and it is on.
    fn indexing(&self) -> bool {
        *self.settled.borrow() && self.is_enabled()
    }

    /// See `cutoff`; before the live feed has one, now, which leaves out
    /// the most.
    fn cutoff(&self) -> u64 {
        self.cutoff.lock().unwrap().unwrap_or_else(now_ms)
    }

    fn is_picked(&self, room_id: &str) -> bool {
        self.picked.lock().unwrap().contains(room_id)
    }

    /// Whether the index reads what a sync leaves out of the room itself, as
    /// `take_in` decides, and tells the media pre-fetch of it.
    #[cfg(not(target_family = "wasm"))]
    pub(super) fn reads_gaps_of(&self, room_id: &str, encrypted: bool) -> bool {
        self.is_enabled() && (encrypted || self.is_picked(room_id))
    }

    fn picked_rooms(&self) -> Vec<String> {
        self.picked.lock().unwrap().iter().cloned().collect()
    }

    /// Writes what was read. Its redactions are recorded as targets first,
    /// so that their rooms are withheld until the index applied them, and go
    /// in with the rest too. `choice` is the account's choice to index what
    /// the sync brought was read under; `None` for history and for sealed
    /// events read again, which their epoch and cut fence.
    pub(super) async fn apply(
        &self,
        changes: Vec<Change>,
        heads: Vec<Head>,
        progress: Option<Progress>,
        joined: Vec<String>,
        seen: u64,
        choice: Option<Choice>,
    ) -> bool {
        self.record_targets(&changes).await;
        if changes.is_empty() && heads.is_empty() && progress.is_none() && joined.is_empty() {
            return true;
        }
        let sealed: HashSet<String> = changes
            .iter()
            .filter_map(|change| match change {
                Change::Sealed(sealed) => Some(sealed.session_id.clone()),
                _ => None,
            })
            .collect();
        let reopens = !joined.is_empty();
        // What the sync brought comes with the heads of its rooms; what is
        // read again (a page, a sealed event) is read once more by itself.
        let live: Vec<String> = match progress {
            None => heads.iter().map(|head| head.room_id.clone()).collect(),
            Some(_) => Vec::new(),
        };
        match self
            .change(Op::Apply {
                changes,
                heads,
                progress,
                joined,
                seen,
                choice,
            })
            .await
        {
            Ok(_) => {
                if reopens {
                    self.load_closed().await;
                }
                self.sealed_written(sealed);
                true
            }
            // There is no index to write to: what the sync brought is
            // fetched again once there is.
            Err(IndexError::Unavailable(_)) => {
                self.missed.lock().unwrap().extend(live);
                false
            }
            Err(IndexError::Failed(error)) => {
                tracing::warn!(%error, "could not add to the search index");
                self.missed.lock().unwrap().extend(live);
                false
            }
        }
    }

    /// Sealed events of `sessions` were written: those whose keys came
    /// before them are read again now, rather than at the next retry.
    fn sealed_written(&self, sessions: HashSet<String>) {
        if sessions.is_empty() {
            return;
        }
        let recent = self.recent_keys.lock().unwrap();
        let due: Vec<String> = sessions
            .into_iter()
            .filter(|session| recent.contains_key(session))
            .collect();
        drop(recent);
        if !due.is_empty() {
            self.unseal_sessions.lock().unwrap().extend(due);
            self.unseal_now.notify_one();
        }
    }

    /// Notes that the keys of `sessions` arrived, for `sealed_written`.
    fn keys_arrived(&self, sessions: &[String]) {
        let now = now_ms();
        let mut recent = self.recent_keys.lock().unwrap();
        recent.retain(|_, at| now.saturating_sub(*at) < RECENT_KEYS.as_millis() as u64);
        for session in sessions {
            recent.insert(session.clone(), now);
        }
    }

    /// Opens `room_id` again to text, after the account joined it again
    /// itself (`Op::Reopen`): left or forgotten, it takes text again under
    /// a new cut. Whether the index took it.
    async fn reopen(&self, room_id: &str) -> bool {
        let reopened = self
            .change(Op::Reopen {
                room_id: room_id.to_owned(),
            })
            .await;
        self.load_closed().await;
        match reopened {
            Ok(_) => true,
            Err(IndexError::Unavailable(_)) => false,
            Err(IndexError::Failed(error)) => {
                tracing::warn!(%error, "could not open a room to the search index again");
                false
            }
        }
    }

    /// A sync, or the room list, has the account in `room_id` again
    /// (`Op::Apply::joined`): a room it left takes text again, one it
    /// forgot does not. What was read before its last cut stays out.
    async fn joined_again(&self, room_id: &str) -> bool {
        self.apply(
            Vec::new(),
            Vec::new(),
            None,
            vec![room_id.to_owned()],
            self.seen(),
            None,
        )
        .await
    }

    /// Applies the targets waiting, in order, and acknowledges each prefix
    /// once the index applied it and wrote what it deleted out of its files.
    /// Whether none waits any more.
    async fn drain_targets(&self) -> bool {
        let drained = self.drain_waiting().await;
        self.applying.store(
            matches!(drained, Drained::Busy),
            std::sync::atomic::Ordering::SeqCst,
        );
        matches!(drained, Drained::All)
    }

    async fn drain_waiting(&self) -> Drained {
        if matches!(self.transport, Transport::None) {
            return if self.drain_targets_without_index().await {
                Drained::All
            } else {
                Drained::Failed
            };
        }
        #[cfg(test)]
        let _held = self.drain_held.read().await;
        loop {
            let targets = match self.targets.read(TARGETS_BATCH).await {
                Ok(targets) => targets,
                Err(error) => {
                    tracing::warn!(%error, "could not read the redactions waiting for the search index");
                    return Drained::Failed;
                }
            };
            let Some(first) = targets.first() else {
                return Drained::All;
            };
            self.applying
                .store(true, std::sync::atomic::Ordering::SeqCst);
            let mut events = Vec::new();
            let (op, last) = match &first.what {
                // The whole index is rebuilt, its picks, choice and what it
                // knows redacted kept.
                What::Everything => (
                    Op::Repair {
                        source: self.targets.source(),
                        seq: first.seq,
                    },
                    first.seq,
                ),
                What::Room => (
                    Op::Invalidate {
                        room_id: first.room_id.clone(),
                        source: self.targets.source(),
                        seq: first.seq,
                    },
                    first.seq,
                ),
                What::Event(_) => {
                    let run: Vec<&Target> = targets
                        .iter()
                        .take_while(|t| matches!(t.what, What::Event(_)))
                        .collect();
                    let last = run.last().map_or(first.seq, |t| t.seq);
                    events = run
                        .into_iter()
                        .filter_map(|t| match &t.what {
                            What::Event(event_id) => Some((t.room_id.clone(), event_id.clone())),
                            What::Room | What::Everything => None,
                        })
                        .collect();
                    let changes = events
                        .iter()
                        .map(|(room_id, event_id)| Change::Redaction {
                            room_id: room_id.clone(),
                            event_id: event_id.clone(),
                        })
                        .collect();
                    (Op::Remove { changes }, last)
                }
            };
            let invalidates = matches!(op, Op::Invalidate { .. } | Op::Repair { .. });
            match self.change(op).await {
                Ok(reply) => {
                    if invalidates {
                        if let Reply::Count(cut) = reply {
                            self.cuts
                                .fetch_max(cut, std::sync::atomic::Ordering::SeqCst);
                        }
                        self.wake.notify_one();
                    }
                    // A redaction of this account's whose answer was lost
                    // and whose sync brought it is done: the index deleted
                    // its event. Not waiting out `UNKNOWN_ANSWER` keeps the
                    // rest of its room in the results. Written down before
                    // the targets are acknowledged: a failure or a stop in
                    // between leaves the targets, which are applied again
                    // (the deletion and its release both change nothing the
                    // second time).
                    if !events.is_empty()
                        && let Err(error) = self.targets.applied(&events).await
                    {
                        tracing::warn!(%error, "could not release the redactions the search index applied; tried again later");
                        return Drained::Failed;
                    }
                    if let Err(error) = self.targets.acknowledge(last).await {
                        tracing::warn!(%error, "could not acknowledge redactions the search index applied");
                        return Drained::Failed;
                    }
                    self.changed.send_modify(|n| *n += 1);
                }
                Err(IndexError::Unavailable(
                    IndexUnavailable::Opening | IndexUnavailable::Busy,
                )) => return Drained::Busy,
                Err(IndexError::Unavailable(_)) => return Drained::Failed,
                Err(IndexError::Failed(error)) => {
                    tracing::warn!(%error, "could not remove from the search index; tried again later");
                    return Drained::Failed;
                }
            }
        }
    }

    /// Without an index the event cache is the only consumer of the
    /// targets: each is acknowledged once the cache applied it (see
    /// `TargetStore::acknowledge`). Whether none waits any more.
    async fn drain_targets_without_index(&self) -> bool {
        loop {
            let last = match self.targets.read(TARGETS_BATCH).await {
                Ok(targets) => match targets.last() {
                    Some(last) => last.seq,
                    None => return true,
                },
                Err(error) => {
                    tracing::warn!(%error, "could not read the redactions waiting for the event cache");
                    return false;
                }
            };
            if let Err(error) = self.targets.acknowledge(last).await {
                tracing::warn!(%error, "could not apply redactions to the event cache; tried again later");
                return false;
            }
        }
    }

    /// Has every picked room brought up to date, for when what the sync
    /// brought may have been missed.
    async fn fill_picked(&self) {
        self.missed.lock().unwrap().extend(self.picked_rooms());
        self.fill_missed().await;
    }

    /// Has the rooms something was missed of brought up to date.
    async fn fill_missed(&self) {
        let rooms: Vec<String> = self.missed.lock().unwrap().iter().cloned().collect();
        for room_id in rooms {
            let added = self
                .change(Op::AddGap {
                    room_id: room_id.clone(),
                    token: None,
                    brought: Vec::new(),
                })
                .await;
            // Not recorded: tried again at the next turn, or the room would
            // show as complete without what was missed.
            if added.is_ok() {
                self.missed.lock().unwrap().remove(&room_id);
            }
        }
        self.wake.notify_one();
    }

    /// The state of the index, as the index says it; `Active::index_state`
    /// leaves out what is not to be shown.
    async fn state(&self) -> IndexState {
        let unavailable = |why| IndexState {
            enabled: self.is_enabled(),
            settled: *self.settled.borrow(),
            unavailable: Some(why),
            ..IndexState::default()
        };
        match self.run(Op::State).await {
            Ok(Reply::State(state)) => state,
            Err(IndexError::Unavailable(why)) => unavailable(why),
            _ => unavailable(IndexUnavailable::Failed),
        }
    }

    /// The stamp of what is read now.
    fn stamp(&self, revision: u64) -> SearchStamp {
        SearchStamp {
            revision,
            session: self.session.clone(),
        }
    }

    /// Closes the index, for the end of the account's run: what is queued
    /// is written first. Its stores can be deleted after this.
    pub(crate) async fn close(&self) {
        // Nothing read in this run is to be shown any more.
        self.narrowed();
        match &self.transport {
            #[cfg(not(target_family = "wasm"))]
            Transport::Thread {
                requests, closed, ..
            } => {
                requests.lock().unwrap().take();
                let closed = closed.lock().unwrap().take();
                if let Some(closed) = closed
                    && matrix_sdk::timeout::timeout(closed, Duration::from_secs(5))
                        .await
                        .is_err()
                {
                    tracing::warn!("the search index did not close in time");
                }
            }
            // The web worker closes with the account worker, or deletes
            // its files when the session is removed. Neither requires an
            // answer from it to finish the account's lifecycle.
            Transport::Host { .. } | Transport::None => {}
        }
    }
}

pub(super) fn unexpected() -> BackendError {
    BackendError::internal("the search index answered something else")
}

// Commands and the stream.
impl Active {
    /// Of `rooms`, those a read may show now: the account is in them, and
    /// no redaction the index has not applied withholds them. `None` while
    /// the redactions waiting are not known yet.
    fn readable(&self, rooms: &[String]) -> Option<Vec<String>> {
        let pending = self.search.targets.pending_rooms()?;
        Some(
            rooms
                .iter()
                .filter(|room_id| !pending.contains(room_id.as_str()) && self.is_joined(room_id))
                .cloned()
                .collect(),
        )
    }

    fn is_joined(&self, room_id: &str) -> bool {
        matrix_sdk::ruma::RoomId::parse(room_id)
            .ok()
            .and_then(|id| self.client.get_room(&id))
            .is_some_and(|room| room.state() == RoomState::Joined)
    }

    /// Runs one read of the index over the rooms of `rooms` it may show
    /// (`readable`), and answers it with the stamp it was read under. After
    /// the read, with nothing awaited in between, it checks that nothing
    /// narrowed what it may show: no narrowing of the revision, the session
    /// not ended, every room read still joined and not withheld. Otherwise it
    /// reads again, and past `GATE_TRIES` answers busy. A store that cannot
    /// say which rooms are withheld answers that the index is opening.
    async fn gate<T, F, Fut>(&self, rooms: &[String], read: F) -> Result<(T, SearchStamp)>
    where
        F: Fn(Vec<String>) -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        for _ in 0..GATE_TRIES {
            let revision = self.search.revision();
            let Some(scope) = self.readable(rooms) else {
                return Err(IndexError::Unavailable(IndexUnavailable::Opening).into());
            };
            let value = read(scope.clone()).await?;
            let still = self
                .readable(&scope)
                .is_some_and(|now| now.len() == scope.len());
            if still && self.search.revision() == revision && !self.ended.get() {
                return Ok((value, self.search.stamp(revision)));
            }
        }
        Err(IndexError::Unavailable(IndexUnavailable::Busy).into())
    }

    /// Of `hits`, those the SDK's own stores do not hold redacted, nor
    /// the edit that gave them their text. One they do is recorded as a
    /// target, which withholds its room until the index applied it, and
    /// moves the revision: the read is made again without it. An event the
    /// SDK does not hold is kept: the index is all there is to go by. A
    /// store that cannot be read answers busy: nothing is shown unchecked.
    async fn still_true(&self, hits: Vec<SearchHit>) -> Result<Vec<SearchHit>> {
        let mut checked = Vec::with_capacity(hits.len());
        let mut lookups = Vec::new();
        for hit in hits {
            let ids = |key| {
                hit.event
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            };
            let (Some(room_id), Some(event_id)) = (ids("room_id"), ids("event_id")) else {
                continue;
            };
            let at = checked.len();
            lookups.push((at, room_id.clone(), event_id));
            if let Some(edit_id) = &hit.edited_by {
                lookups.push((at, room_id, edit_id.clone()));
            }
            checked.push(hit);
        }
        let redacted = self
            .redacted_in_sdk(&lookups)
            .await
            .map_err(|()| BackendError::from(IndexError::Unavailable(IndexUnavailable::Busy)))?;
        let mut dropped = vec![false; checked.len()];
        let mut noticed = Vec::new();
        for ((at, room_id, event_id), redacted) in lookups.into_iter().zip(redacted) {
            if redacted {
                dropped[at] = true;
                noticed.push(Change::Redaction { room_id, event_id });
            }
        }
        if !noticed.is_empty() {
            tracing::info!(
                count = noticed.len(),
                "the search index had redacted messages it missed; they are removed"
            );
            self.search.record_targets(&noticed).await;
        }
        Ok(checked
            .into_iter()
            .zip(dropped)
            .filter_map(|(hit, dropped)| (!dropped).then_some(hit))
            .collect())
    }

    /// Whether the SDK's event store holds each of these events redacted.
    /// It is read directly, without loading the rooms' event caches, which
    /// write what they apply to it: a page of hits from many rooms costs a
    /// look-up per hit. An event it does not hold is taken as it is; a
    /// store that cannot be read is an error.
    async fn redacted_in_sdk<T>(
        &self,
        events: &[(T, String, String)],
    ) -> std::result::Result<Vec<bool>, ()> {
        use matrix_sdk_base::event_cache::store::EventCacheStoreLockState;
        if events.is_empty() {
            return Ok(Vec::new());
        }
        let store = match self.client.event_cache_store().lock().await {
            Ok(EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store)) => {
                store
            }
            Err(error) => {
                tracing::warn!(%error, "could not read the event store to check search results");
                return Err(());
            }
        };
        let store = &store;
        futures_util::future::join_all(events.iter().map(|(_, room_id, event_id)| async move {
            #[cfg(test)]
            if self.search.failing_lookup.lock().unwrap().as_deref() == Some(event_id.as_str()) {
                return Err(());
            }
            let (Ok(room_id), Ok(event_id)) = (
                matrix_sdk::ruma::RoomId::parse(room_id.as_str()),
                OwnedEventId::try_from(event_id.as_str()),
            ) else {
                return Ok(false);
            };
            match store.find_event(&room_id, &event_id).await {
                Ok(Some(event)) => Ok(raw_value(event.raw()).is_some_and(|e| {
                    e.get("unsigned")
                        .and_then(|u| u.get("redacted_because"))
                        .is_some_and(|r| !r.is_null())
                })),
                Ok(None) => Ok(false),
                Err(error) => {
                    tracing::warn!(%error, "could not read the event store to check a search result");
                    Err(())
                }
            }
        }))
        .await
        .into_iter()
        .collect()
    }

    pub(crate) async fn search_messages(&self, params: SearchParams) -> Result<SearchPage> {
        let (page, stamp) = self
            .gate(&params.filter.rooms, |rooms| {
                let mut params = params.clone();
                params.filter.rooms = rooms;
                async move {
                    match self.search.run(Op::Search(params)).await? {
                        Reply::Page(mut page) => {
                            page.results = self.still_true(page.results).await?;
                            Ok(page)
                        }
                        _ => Err(unexpected()),
                    }
                }
            })
            .await?;
        Ok(SearchPage { stamp, ..page })
    }

    pub(crate) async fn search_count(&self, filter: SearchFilter) -> Result<SearchTotal> {
        let (count, stamp) = self
            .gate(&filter.rooms, |rooms| {
                let mut filter = filter.clone();
                filter.rooms = rooms;
                async move {
                    match self.search.run(Op::Count(filter)).await? {
                        Reply::Count(n) => Ok(n),
                        _ => Err(unexpected()),
                    }
                }
            })
            .await?;
        Ok(SearchTotal { count, stamp })
    }

    pub(crate) async fn search_suggest(
        self: &Arc<Self>,
        params: SuggestParams,
    ) -> Result<Suggestions> {
        if params.kind != SuggestKind::Domains {
            let (people, stamp) = self
                .gate(&params.rooms, |rooms| self.people_lately(&params, rooms))
                .await?;
            return Ok(Suggestions {
                items: people.iter().map(|one| one.user_id.clone()).collect(),
                people: Some(people),
                stamp,
            });
        }
        let (items, stamp) = self
            .gate(&params.rooms, |rooms| {
                let asked = Op::Domains {
                    rooms,
                    query: params.query.clone(),
                    limit: params.limit,
                };
                async move {
                    match self.search.run(asked).await? {
                        Reply::Strings(list) => Ok(list),
                        _ => Err(unexpected()),
                    }
                }
            })
            .await?;
        Ok(Suggestions {
            items,
            people: None,
            stamp,
        })
    }

    pub(crate) async fn search_emoji(&self, params: EmojiParams) -> Result<EmojiAliases> {
        // Only what the rooms searched that the account is in were reacted
        // with.
        let (items, stamp) = self
            .gate(&params.rooms, |rooms| {
                let params = params.clone();
                async move {
                    match self.search.run(Op::Emoji { params, rooms }).await? {
                        Reply::Emoji(list) => Ok(list),
                        _ => Err(unexpected()),
                    }
                }
            })
            .await?;
        Ok(EmojiAliases { items, stamp })
    }

    pub(crate) async fn search_message(&self, params: MessageParams) -> Result<MessageHit> {
        let (hit, stamp) = self
            .gate(std::slice::from_ref(&params.room_id), |rooms| {
                let params = params.clone();
                async move {
                    if rooms.is_empty() {
                        return Ok(None);
                    }
                    match self.search.run(Op::Message(params)).await? {
                        Reply::Hit(hit) => {
                            Ok(self.still_true(hit.into_iter().collect()).await?.pop())
                        }
                        _ => Err(unexpected()),
                    }
                }
            })
            .await?;
        Ok(MessageHit { hit, stamp })
    }

    /// The stamp a `room.mention` card of `room_id` is read under, and
    /// whether it may be shown: the room is joined and no redaction waiting
    /// withholds it. A card read under it is dropped once it is older than
    /// the index's state.
    pub(crate) fn mention_stamp(&self, room_id: &str) -> (bool, SearchStamp) {
        let revision = self.search.revision();
        let shown = self
            .readable(&[room_id.to_owned()])
            .is_some_and(|rooms| !rooms.is_empty());
        (shown, self.search.stamp(revision))
    }

    /// Waits until `room_id` may be shown, as a deletion in it is applied,
    /// for `MENTION_SCAN_WAIT` at most, or for as long as the index is only
    /// busy with it (`SearchIndex::applying`): the session it is shown under, or
    /// `None` if it may not be shown by then, or the account's run ended.
    /// A Recent Mentions scan lists nothing of a withheld room, and a page
    /// of history that brings a redaction withholds its own room for a
    /// moment.
    pub(crate) async fn mention_shown(&self, room_id: &str) -> Option<String> {
        let mut looks = MENTION_SCAN_WAIT.as_millis() / MENTION_SCAN_PAUSE.as_millis();
        let mut pause = MENTION_SCAN_PAUSE;
        loop {
            if self.ended.get() {
                return None;
            }
            let (shown, stamp) = self.mention_stamp(room_id);
            if shown {
                return Some(stamp.session);
            }
            looks = looks.saturating_sub(1);
            let busy = self
                .search
                .applying
                .load(std::sync::atomic::Ordering::SeqCst)
                && self.is_joined(room_id);
            if looks == 0 {
                if !busy {
                    return None;
                }
                // Busy for long: opening a large index, say.
                pause = MENTION_SCAN_PAUSE * 20;
            }
            sleep(pause).await;
        }
    }

    /// Whether a `room.mention` card read under `stamp` still holds now.
    pub(crate) fn mention_still(&self, room_id: &str, stamp: &SearchStamp) -> bool {
        let (shown, now) = self.mention_stamp(room_id);
        shown && now == *stamp && !self.ended.get()
    }

    pub(crate) async fn search_pick_room(&self, params: PickRoomParams) -> Result<()> {
        let room_id = Active::room_id(&params.room_id)?.to_string();
        // A room the account is in again takes its history, whatever the
        // index last heard of it.
        if params.picked && self.is_joined(&room_id) && !self.search.reopen(&room_id).await {
            return Err(BackendError::new(
                ErrorCode::Storage,
                "the search index could not take the room",
            ));
        }
        self.search
            .change(Op::Pick {
                room_id: room_id.clone(),
                picked: params.picked,
            })
            .await?;
        {
            let mut picked = self.search.picked.lock().unwrap();
            if params.picked {
                picked.insert(room_id);
            } else {
                picked.remove(&room_id);
            }
        }
        self.search.wake.notify_one();
        Ok(())
    }

    /// The comparison with the homeserver recorded the account's membership
    /// of `room_id`, which no sync brings (`reconcile.rs`): a room left takes
    /// no more text, as one the sync says was left, and one joined again
    /// takes it again, unless forgotten here. Reads leave a room left out at
    /// once whatever the index took: they ask the SDK.
    pub(crate) async fn search_membership_recorded(&self, room_id: &str, joined: bool) {
        self.search.narrowed();
        if joined {
            self.search.joined_again(room_id).await;
        } else {
            self.search.left(room_id).await;
        }
    }

    /// An event fetched outside the sync and the index's own fetching (a
    /// notification, a mention card, an event looked up by time): if it
    /// says something was redacted, that is recorded as a target.
    pub(crate) async fn search_saw(&self, room_id: &str, event: &Value) {
        self.search_saw_all(room_id, [event]).await;
    }

    /// What a reader shows of `raw`, an event of `room` as the SDK's copies
    /// hold it, which may not know yet what the search index knows
    /// redacted, or what a redaction target waiting for it names: the event
    /// as its redaction leaves it, or without the edit bundled with it,
    /// where one of them does. Unchanged where nothing is known. Where it
    /// cannot be told what is known (the index does not answer, a target
    /// names the whole room, the index applied an invalidation of it), the
    /// homeserver's copy, or, failing that, the event as its redaction
    /// would leave it: nothing says the copy here may be shown.
    pub(crate) async fn as_known_here(&self, room: &matrix_sdk::Room, raw: Value) -> Value {
        known_here(&self.search, room, raw).await
    }

    /// Which of `event_ids` of `room_id` the search index knows redacted,
    /// for what is shown from the SDK's copies, which may not know yet.
    /// `None` when the index cannot say now; empty where there is none.
    pub(crate) async fn search_known_redacted(
        &self,
        room_id: &str,
        event_ids: Vec<String>,
    ) -> Option<HashSet<String>> {
        self.search_known_redacted_by(room_id, event_ids, None)
            .await
    }

    /// As [`Self::search_known_redacted`], asking the index again while it
    /// answers busy, until `deadline` (`patiently`).
    pub(crate) async fn search_known_redacted_by(
        &self,
        room_id: &str,
        event_ids: Vec<String>,
        deadline: Option<Instant>,
    ) -> Option<HashSet<String>> {
        if event_ids.is_empty() {
            return Some(HashSet::new());
        }
        let op = Op::Redacted {
            room_id: room_id.to_owned(),
            event_ids,
        };
        tombstones(patiently(deadline, || self.search.run(op.clone())).await)
    }

    /// Whether what the index knows redacted in `room_id` may be short of
    /// what was: it applied an invalidation of the room, or of everything,
    /// whose targets were not known one by one. `None` while it cannot say;
    /// asked again while the index answers busy, until `deadline`
    /// (`patiently`).
    pub(crate) async fn search_repaired(
        &self,
        room_id: &str,
        deadline: Option<Instant>,
    ) -> Option<bool> {
        let op = Op::Invalidated {
            room_id: room_id.to_owned(),
        };
        match patiently(deadline, || self.search.run(op.clone())).await {
            Ok(Reply::Count(count)) => Some(count > 0),
            Err(IndexError::Unavailable(IndexUnavailable::NoStorage)) => Some(false),
            _ => None,
        }
    }

    /// [`Self::search_saw`] for a page of events, recorded together.
    pub(crate) async fn search_saw_all<'a>(
        &self,
        room_id: &str,
        events: impl IntoIterator<Item = &'a Value>,
    ) {
        let changes: Vec<Change> = events
            .into_iter()
            .filter_map(|event| match read_event(room_id, event, &self.user_id) {
                Some(change @ Change::Redaction { .. }) => Some(change),
                _ => None,
            })
            .collect();
        if !changes.is_empty() {
            self.search.record_targets(&changes).await;
        }
    }

    /// This device learned that `event_ids` of `room_id` were redacted, from
    /// what said so without the mark an event's own copy carries (a list
    /// that strips what it removed, a notification client's verdict):
    /// written down as the index's targets before it is shown. Whether it
    /// was written down.
    pub(crate) async fn search_deleted_seen(
        &self,
        room_id: &str,
        event_ids: impl IntoIterator<Item = String>,
    ) -> bool {
        let changes: Vec<Change> = event_ids
            .into_iter()
            .map(|event_id| Change::Redaction {
                room_id: room_id.to_owned(),
                event_id,
            })
            .collect();
        changes.is_empty() || self.search.record_targets(&changes).await
    }

    /// What an answer of the homeserver about `room` says was redacted, in
    /// the events it holds where the endpoint puts them, bundled ones
    /// included, written down as the index's targets before the answer is
    /// shown.
    /// `request` is the path asked for, with its query.
    pub(crate) async fn search_saw_answer(
        &self,
        room: &matrix_sdk::Room,
        request: &str,
        answer: &Value,
    ) {
        let rules = room.clone_info().room_version_rules_or_default().redaction;
        let found = answer_targets(request, answer, &rules);
        self.search_deleted_seen(
            room.room_id().as_str(),
            found.into_iter().map(|id| id.to_string()),
        )
        .await;
    }

    /// This client queued a redaction of `event_id` as `key`, or is about
    /// to send it: its room is withheld while it waits, and that it waits
    /// is written down before this returns.
    /// A failure to write it down is an error: the redaction is not sent
    /// (`Redactions::sending`), and it waits no more.
    pub(crate) async fn search_redaction_queued(
        &self,
        key: &str,
        room_id: &str,
        event_id: &str,
    ) -> std::result::Result<(), String> {
        let queued = self.search.targets.queue(key, room_id, event_id).await;
        if let Err(error) = &queued {
            tracing::error!(%error, "could not write down a redaction waiting for its answer");
            let _ = self.search.targets.dropped(key).await;
        }
        self.search.changed.send_modify(|n| *n += 1);
        queued
    }

    /// The homeserver accepted the redaction queued as `key`: it goes from
    /// the index now rather than with the sync that brings it.
    pub(crate) async fn search_redaction_accepted(&self, key: &str) {
        if let Err(error) = self.search.targets.accepted(key).await {
            tracing::error!(%error, "could not record a redaction for the search index");
        }
    }

    /// The redaction queued as `key` will not be applied: canceled, or
    /// refused by the homeserver.
    pub(crate) async fn search_redaction_dropped(&self, key: &str) {
        if let Err(error) = self.search.targets.dropped(key).await {
            tracing::error!(%error, "could not write down a redaction given up");
        }
        self.search.changed.send_modify(|n| *n += 1);
    }

    /// The redactions the send queue held at the start, or after updates
    /// were missed, were told. Says whether that was written down: until
    /// it is, no room is readable.
    pub(crate) async fn search_queue_known(&self) -> bool {
        let known = self.search.targets.queue_known().await;
        if let Err(error) = &known {
            tracing::error!(%error, "could not write down the redactions waiting at the start");
        }
        #[cfg(test)]
        self.search
            .queue_told
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.search.changed.send_modify(|n| *n += 1);
        known.is_ok()
    }

    /// Updates of the send queue were missed: no room is readable until its
    /// redactions were read again (`search_queue_known`).
    pub(crate) fn search_queue_unknown(&self) {
        self.search.targets.queue_unknown();
        self.search.changed.send_modify(|n| *n += 1);
    }

    /// The rooms picked, and those the index has as left.
    #[cfg(test)]
    pub(crate) async fn search_picks_and_closed(&self) -> (Vec<String>, Vec<String>) {
        let closed = match self.search.run(Op::Closed).await {
            Ok(Reply::Rooms(rooms)) => rooms,
            other => panic!("{other:?}"),
        };
        (self.search.picked_rooms(), closed)
    }

    /// The account forgets `room_id`, which it left (`room.forget`): before
    /// the homeserver is asked, the room is closed to every writer of text,
    /// its cut moves, what the index has of it goes and is written out of
    /// its files, in that order, and the forget is recorded as not
    /// confirmed yet. Only then may the homeserver be asked: an error here
    /// asks nothing.
    pub(crate) async fn search_forget_closing(&self, room_id: &str) -> Result<()> {
        self.search.picked.lock().unwrap().remove(room_id);
        match self
            .search
            .change(Op::Leave {
                room_id: room_id.to_owned(),
                forget: true,
            })
            .await
        {
            Ok(reply) => {
                if let Reply::Count(cut) = reply {
                    self.search
                        .cuts
                        .fetch_max(cut, std::sync::atomic::Ordering::SeqCst);
                }
                self.search
                    .closed
                    .lock()
                    .unwrap()
                    .insert(room_id.to_owned());
                self.search.narrowed();
                Ok(())
            }
            // No index here: nothing of the room is kept to delete.
            Err(IndexError::Unavailable(IndexUnavailable::NoStorage)) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    /// The homeserver confirmed the forget of `room_id`, or it no longer
    /// waits (`search_forget_closing`).
    pub(crate) async fn search_forget_sent(&self, room_id: &str) {
        if let Err(error) = self
            .search
            .change(Op::ForgetSent {
                room_id: room_id.to_owned(),
            })
            .await
        {
            tracing::warn!(
                ?error,
                "could not record that a forget was confirmed; it is asked again"
            );
        }
    }

    /// The rooms whose forget was recorded and not confirmed: asked again
    /// at the start. Where there is no index, none.
    pub(crate) async fn search_forgets_waiting(&self) -> Result<Vec<String>> {
        match self.search.run(Op::Forgotten).await {
            Ok(Reply::Rooms(rooms)) => Ok(rooms),
            Ok(_) => Err(unexpected()),
            Err(IndexError::Unavailable(IndexUnavailable::NoStorage)) => Ok(Vec::new()),
            Err(error) => Err(error.into()),
        }
    }

    /// The account joined `room_id` itself (`room.join`): it takes text
    /// again, and what was read before it left stays out.
    pub(crate) async fn search_joined_here(&self, room_id: &str) {
        self.search.narrowed();
        self.search.reopen(room_id).await;
        if let Err(error) = self
            .search
            .change(Op::ForgetSent {
                room_id: room_id.to_owned(),
            })
            .await
        {
            tracing::warn!(
                ?error,
                "could not record a room joined again in the search index"
            );
        }
    }

    /// The settings delete what is indexed of a room, which the account may
    /// still be in, and its pick.
    pub(crate) async fn search_forget_room(&self, params: ForgetRoomParams) -> Result<()> {
        let room_id = params.room_id.clone();
        self.search.picked.lock().unwrap().remove(&room_id);
        let reply = self.search.change(Op::Forget { room_id }).await;
        self.search.narrowed();
        if let Reply::Count(cut) = reply? {
            self.search
                .cuts
                .fetch_max(cut, std::sync::atomic::Ordering::SeqCst);
        }
        Ok(())
    }

    pub(crate) async fn search_reset(&self, params: ResetIndexParams) -> Result<()> {
        let reset = match self.search.run(Op::State).await {
            Err(
                error @ IndexError::Unavailable(
                    IndexUnavailable::Failed
                    | IndexUnavailable::Unreadable
                    | IndexUnavailable::Newer,
                ),
            ) => Err(error),
            _ => {
                let reply = self
                    .search
                    .change(Op::Reset {
                        keep_picks: params.keep_picks,
                    })
                    .await;
                self.search.narrowed();
                reply.map(|reply| {
                    if let Reply::Count(cut) = reply {
                        self.search
                            .cuts
                            .fetch_max(cut, std::sync::atomic::Ordering::SeqCst);
                    }
                })
            }
        };
        match reset {
            Ok(()) => {}
            // An index that cannot be opened is deleted and made again: the
            // account's choice, and the rooms picked with `keep_picks`, as
            // this run knows them, go into the new one.
            Err(IndexError::Unavailable(
                IndexUnavailable::Failed | IndexUnavailable::Unreadable | IndexUnavailable::Newer,
            )) => {
                let picks = self.search.picked_rooms();
                self.search.recreate().await?;
                // Whatever a page read before is not to be shown again.
                self.search.narrowed();
                // The new index must open before this says it is made.
                self.search.run(Op::State).await?;
                let handed = *self.search.handed.lock().unwrap();
                if *self.search.settled.borrow() {
                    self.search
                        .change(Op::SetEnabled(self.search.is_enabled()))
                        .await?;
                } else if let Some(handed) = handed {
                    // The choice the app handed this run, which the old
                    // index never took.
                    self.search.change(Op::SetDefault(handed)).await?;
                }
                if params.keep_picks {
                    for room_id in picks {
                        self.search
                            .change(Op::Pick {
                                room_id,
                                picked: true,
                            })
                            .await?;
                    }
                }
                self.search.load().await;
            }
            Err(error) => return Err(error.into()),
        }
        if !params.keep_picks {
            self.search.picked.lock().unwrap().clear();
        }
        self.search.wake.notify_one();
        Ok(())
    }

    pub(crate) async fn search_set_indexing(&self, params: SetIndexingParams) -> Result<()> {
        let was = self.search.indexing();
        if params.only_if_unset {
            *self.search.handed.lock().unwrap() = Some(params.enabled);
            self.search
                .choices
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.search.change(Op::SetDefault(params.enabled)).await?;
            self.search.load().await;
        } else {
            self.search
                .choices
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.search.change(Op::SetEnabled(params.enabled)).await?;
            {
                let _publishing = self.search.publishing.lock().await;
                self.search.enabled.send_replace(params.enabled);
                self.search.settled.send_replace(true);
            }
            self.search.load_choice().await;
        }
        if self.search.indexing() && !was {
            // What came while it was off is fetched for the picked rooms.
            self.search.fill_picked().await;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) async fn search_index_state_for_tests(&self) -> IndexState {
        self.index_state(None).await.1
    }

    /// The state the stream shows: room status and the stamp of what a
    /// search may show.
    async fn index_state(&self, last: Option<(u64, &IndexState)>) -> (u64, IndexState) {
        let revision = self.search.revision();
        let status_epoch = || {
            self.search
                .status_epoch
                .load(std::sync::atomic::Ordering::SeqCst)
        };
        let before = status_epoch();
        let mut state = self.search.state().await;
        let epoch = status_epoch();
        if before != epoch {
            state.unavailable.get_or_insert(IndexUnavailable::Busy);
        }
        let mut state = shown_state(
            state,
            last.filter(|(saved, _)| *saved == epoch)
                .map(|(_, state)| state),
            self.search.targets.pending_rooms(),
            |room_id| self.is_joined(room_id),
        );
        state.stamp = self.search.stamp(revision);
        (epoch, state)
    }

    pub(crate) async fn search_index_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut changed = self.search.changed.subscribe();
        let mut enabled = self.search.enabled.subscribe();
        let mut settled = self.search.settled.subscribe();
        let mut revision = self.search.revision.subscribe();
        let mut moved = match &self.search.transport {
            Transport::Host { host, location, .. } => host.search_index_events(location),
            _ => None,
        };
        let mut last: Option<(u64, IndexState)> = None;
        loop {
            let (epoch, state) = self
                .index_state(last.as_ref().map(|(epoch, state)| (*epoch, state)))
                .await;
            // An index opening or busy says nothing when it is done: it is
            // asked again.
            let opening = matches!(
                state.unavailable,
                Some(IndexUnavailable::Opening | IndexUnavailable::Busy)
            );
            if last.as_ref().map(|(_, state)| state) != Some(&state) {
                emitter.snap(&state);
            }
            last = Some((epoch, state));
            tokio::select! {
                result = changed.changed() => if result.is_err() { return Ok(()) },
                result = enabled.changed() => if result.is_err() { return Ok(()) },
                result = settled.changed() => if result.is_err() { return Ok(()) },
                // What may be shown narrowed: told at once.
                result = revision.changed() => {
                    if result.is_err() { return Ok(()) }
                    revision.borrow_and_update();
                    continue;
                }
                () = sleep(OPENING_RECHECK), if opening => {}
                () = index_moved(&mut moved) => {}
            }
            sleep(STATE_PAUSE).await;
            changed.borrow_and_update();
            enabled.borrow_and_update();
            settled.borrow_and_update();
            if let Some(moved) = &mut moved {
                moved.borrow_and_update();
            }
        }
    }
}

/// The room status list is independent of whether search results may be
/// shown. Redactions can withhold the latter while the room's index and
/// history fetcher continue running.
fn shown_state(
    mut state: IndexState,
    last: Option<&IndexState>,
    pending: Option<Pending>,
    is_joined: impl Fn(&str) -> bool,
) -> IndexState {
    if let Some(pending) = pending {
        state.withheld = pending.len() as u64;
    } else {
        state.unavailable.get_or_insert(IndexUnavailable::Opening);
    }

    // An unavailable snapshot did not read the rooms. Keep the last list
    // until a read succeeds, while still dropping rooms the account left.
    state.rooms_known = state.unavailable.is_none();
    if !state.rooms_known {
        state.rooms.clear();
        if matches!(
            state.unavailable,
            Some(IndexUnavailable::Opening | IndexUnavailable::Busy)
        ) && let Some(last) = last.filter(|last| last.rooms_known)
        {
            state.rooms.clone_from(&last.rooms);
            state.rooms_known = true;
        }
    }
    state.rooms.retain(|room| is_joined(&room.room_id));
    state
}

/// Waits until the host's index came or went (`Host::search_index_events`);
/// never, where the host does not tell.
async fn index_moved(moved: &mut Option<watch::Receiver<u64>>) {
    if let Some(events) = moved
        && events.changed().await.is_ok()
    {
        return;
    }
    std::future::pending().await
}

/// The newest event of a room the index has seen, from the event as given.
fn head_of(room_id: &str, event: &Value) -> Option<Head> {
    Some(Head {
        room_id: room_id.to_owned(),
        event_id: event.get("event_id")?.as_str()?.to_owned(),
        ts: event.get("origin_server_ts")?.as_u64()?,
    })
}

fn is_sealed(event: &Value) -> bool {
    event.get("type").and_then(Value::as_str) == Some(ENCRYPTED)
}

/// What one event changes in the index, as given; `None` for one it does
/// not take.
fn read_event(room_id: &str, event: &Value, me: &OwnedUserId) -> Option<Change> {
    if is_sealed(event) {
        sealed_of(room_id, event)
            .map(Change::Sealed)
            .or_else(|| extract::redacted_copy(room_id, event))
    } else {
        change_of(room_id, event, me)
    }
}

// A prior build marked a new login in its SDK state store. Finish any
// such reset on the search path so upgrading never opens an old index.
const LEGACY_FRESH: &[u8] = b"dirac.search.fresh";

/// What the index knows redacted, from its answer: `None` while it cannot
/// say, whatever the reason, as an index that exists may know more than
/// the SDK's copies. Only where no index can be kept does none know more.
/// How long a read that must not hang (a mention's card) waits in all for
/// an index that answered busy to answer again.
pub(crate) const INDEX_PATIENCE: Duration = Duration::from_secs(3);
/// The first wait before a request the index answered busy is made again;
/// each wait doubles, up to `PATIENT_STEP_MAX`.
const PATIENT_STEP: Duration = Duration::from_millis(100);
const PATIENT_STEP_MAX: Duration = Duration::from_millis(800);

/// A request to the index (`attempt`), made again while the index answers
/// busy (behind on its requests, not broken: it answers again once it
/// caught up) until `deadline`. The first try is made as without one; the
/// tries after it end at `deadline`, which then answers busy. Without a
/// deadline the first answer is the answer. Only the index is asked
/// again, so nothing reaches the homeserver twice.
async fn patiently<T, F, Fut>(
    deadline: Option<Instant>,
    mut attempt: F,
) -> std::result::Result<T, IndexError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = std::result::Result<T, IndexError>>,
{
    let mut answer = attempt().await;
    let Some(deadline) = deadline else {
        return answer;
    };
    let mut step = PATIENT_STEP;
    while matches!(answer, Err(IndexError::Unavailable(IndexUnavailable::Busy))) {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        matrix_sdk::sleep::sleep(step.min(left)).await;
        step = (step * 2).min(PATIENT_STEP_MAX);
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        answer = match matrix_sdk::timeout::timeout(attempt(), left).await {
            Ok(answer) => answer,
            Err(_) => break,
        };
    }
    answer
}

fn tombstones(answer: std::result::Result<Reply, IndexError>) -> Option<HashSet<String>> {
    match answer {
        Ok(Reply::Strings(list)) => Some(list.into_iter().collect()),
        Err(IndexError::Unavailable(IndexUnavailable::NoStorage)) => Some(HashSet::new()),
        _ => None,
    }
}

/// Where earlier versions kept the removals the index had not taken.
const OLD_REMOVALS: [&[u8]; 2] = [b"dirac.search.book", b"dirac.search.removals"];

impl SearchIndex {
    /// The account left `room_id`: it takes no more text, and is no longer
    /// picked. What is indexed of it stays, and reads leave it out.
    async fn left(&self, room_id: &str) {
        self.picked.lock().unwrap().remove(room_id);
        match self
            .change(Op::Leave {
                room_id: room_id.to_owned(),
                forget: false,
            })
            .await
        {
            Ok(_) => {
                self.closed.lock().unwrap().insert(room_id.to_owned());
            }
            Err(error) => {
                tracing::warn!(?error, "could not record a room left in the search index");
            }
        }
    }

    /// What an earlier version left of the removals it kept itself: with
    /// any still waiting, the index is deleted, keeping its picks, since it
    /// cannot tell which were applied. Then they go: a stop in between
    /// deletes it once more at the next start, which costs a new fill and
    /// leaves nothing behind. Tried until done, before anything is read:
    /// only where there is no index that can be opened is it left for a
    /// later start.
    async fn settle_old_removals(&self) {
        let mut pause = RETRY_PAUSE;
        while !self.settle_old_removals_once().await {
            sleep(pause).await;
            pause = (pause * 2).min(Duration::from_secs(60));
        }
    }

    /// One try of [`Self::settle_old_removals`]: whether it is settled.
    async fn settle_old_removals_once(&self) -> bool {
        let Some(client) = &self.store else {
            return true;
        };
        let mut waiting = false;
        let mut found = Vec::new();
        for key in OLD_REMOVALS {
            match client.state_store().get_custom_value(key).await {
                Ok(Some(value)) => {
                    found.push(key);
                    let empty = crate::util::from_json_slice::<Value>(&value).is_ok_and(|value| {
                        let list = value.get("waiting").unwrap_or(&value);
                        list.as_array().is_some_and(Vec::is_empty)
                    });
                    waiting |= !empty;
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(%error, "could not read what an earlier version kept of the search index; trying again");
                    return false;
                }
            }
        }
        if waiting {
            tracing::info!(
                "the search index had removals waiting from an earlier version: it is made again"
            );
            match self.change(Op::Reset { keep_picks: true }).await {
                Ok(reply) => {
                    if let Reply::Count(cut) = reply {
                        self.cuts
                            .fetch_max(cut, std::sync::atomic::Ordering::SeqCst);
                    }
                    self.narrowed();
                }
                // Not now: tried again.
                Err(IndexError::Unavailable(
                    IndexUnavailable::Opening | IndexUnavailable::Busy,
                ))
                | Err(IndexError::Failed(_)) => return false,
                // No index that can be opened here, which nothing reads:
                // the removals are kept for a start that has one.
                Err(IndexError::Unavailable(_)) => return true,
            }
        }
        for key in found {
            if let Err(error) = client.state_store().remove_custom_value(key).await {
                tracing::warn!(%error, "could not delete what an earlier version kept of the search index");
            }
        }
        true
    }
}

/// Starts what keeps the index: the live feed, the history fetcher, the
/// second reading of sealed events, the drainer of redaction targets and
/// what follows the account's memberships. `updates` is subscribed before
/// the sync starts, so that nothing it brings is missed.
pub(crate) fn start(active: &Arc<Active>, updates: broadcast::Receiver<Arc<RoomUpdates>>) {
    // Every redaction the SDK sends withholds its room from the moment it
    // goes, whatever sent it; its answer is taken in below.
    let (unknown, answered) = tokio::sync::mpsc::unbounded_channel();
    active
        .client
        .set_redaction_observer(Some(Arc::new(Redactions {
            active: Arc::downgrade(active),
            unknown,
        })));
    // The pages and fetches a stop left are asked for again at once, not
    // once the index opened: their rooms are held, and copies shown from
    // them are read from the homeserver, until then.
    active.keep(super::spawn_small(Box::pin(recover(active.clone()))));
    let setup = active.clone();
    // On the heap, and so is each part that runs alongside the others: a
    // join holds its parts inline, and each poll of it would otherwise
    // reserve stack for all of them (see `work` in `account`).
    active.keep(super::spawn_small(Box::pin(async move {
        let feed = Feed::default();
        let search = &setup.search;
        let seen = || (search.seen(), search.choice_now());
        feeding(&feed, updates, search, &setup.user_id, seen, async {
            search.load().await;
            search.settle_old_removals().await;
            // The app was closed, or the index off: what came meanwhile is
            // fetched for the picked rooms.
            if search.indexing() {
                search.fill_picked().await;
            }
            futures_util::join!(
                Box::pin(take_in(&setup, &feed)),
                Box::pin(history(setup.clone())),
                Box::pin(keys(setup.clone())),
                Box::pin(drainer(setup.clone())),
                Box::pin(memberships(setup.clone())),
                Box::pin(unknown_answers(setup.clone(), answered)),
                Box::pin(forgets(setup.clone()))
            );
        })
        .await;
    })));
}

/// Asks again the forgets an earlier run recorded and did not see
/// confirmed (`Active::forget_again`), once the first sync of this run told
/// what the account is in now: a room joined again or invited to meanwhile
/// is never deleted for it. Beside the rest, so that a slow homeserver holds
/// up nothing else; tried again until the index says which wait.
async fn forgets(active: Arc<Active>) {
    active.first_sync().await;
    let mut pause = RETRY_PAUSE;
    while let Err(error) = active.forget_again().await {
        tracing::warn!(?error, "could not read the forgets waiting; tried again");
        sleep(pause).await;
        pause = (pause * 2).min(Duration::from_secs(300));
    }
}

/// What hears of the redactions the SDK sends (`RedactionObserver`). The
/// SDK waits for each call: what it is told is written down before the
/// request goes, and its answer before the send queue retires it.
struct Redactions {
    active: std::sync::Weak<Active>,
    /// Those whose answer said nothing, for [`unknown_answers`].
    unknown: tokio::sync::mpsc::UnboundedSender<String>,
}

impl matrix_sdk::room::RedactionObserver for Redactions {
    fn sending<'a>(
        &'a self,
        room_id: &'a matrix_sdk::ruma::RoomId,
        event_id: &'a matrix_sdk::ruma::EventId,
        txn_id: &'a matrix_sdk::ruma::TransactionId,
    ) -> matrix_sdk_base::BoxFuture<'a, std::result::Result<(), String>> {
        Box::pin(async move {
            match self.active.upgrade() {
                Some(active) => {
                    active
                        .search_redaction_queued(
                            txn_id.as_str(),
                            room_id.as_str(),
                            event_id.as_str(),
                        )
                        .await
                }
                None => Ok(()),
            }
        })
    }

    fn answered<'a>(
        &'a self,
        txn_id: &'a matrix_sdk::ruma::TransactionId,
        outcome: matrix_sdk::room::RedactionOutcome,
    ) -> matrix_sdk_base::BoxFuture<'a, ()> {
        use matrix_sdk::room::RedactionOutcome;
        Box::pin(async move {
            let Some(active) = self.active.upgrade() else {
                return;
            };
            match outcome {
                RedactionOutcome::Accepted => {
                    active.search_redaction_accepted(txn_id.as_str()).await
                }
                RedactionOutcome::Refused => active.search_redaction_dropped(txn_id.as_str()).await,
                RedactionOutcome::Unknown => {
                    let _ = self.unknown.send(txn_id.to_string());
                }
            }
        })
    }
}

/// A redaction whose answer said neither yes nor no keeps its room withheld
/// until it is answered again (the send queue tries again), its sync brings
/// it (`Kept::insert`), the next start finds it no longer queued
/// (`TargetStore::queue_known`), or [`UNKNOWN_ANSWER`] passed: then it is
/// taken as applied.
async fn unknown_answers(
    active: Arc<Active>,
    mut unknown: tokio::sync::mpsc::UnboundedReceiver<String>,
) {
    use futures_util::stream::FuturesUnordered;
    let mut waiting = FuturesUnordered::new();
    loop {
        tokio::select! {
            key = unknown.recv() => match key {
                None => return,
                Some(key) => waiting.push(async move {
                    sleep(UNKNOWN_ANSWER).await;
                    key
                }),
            },
            Some(key) = waiting.next() => active.search_redaction_accepted(&key).await,
        }
    }
}

/// Applies the redaction targets as they come, and those the index did not
/// take now and then.
async fn drainer(active: Arc<Active>) {
    let search = &active.search;
    let mut revision = search.revision.subscribe();
    // What an earlier run kept comes first: no read is answered before.
    while let Err(error) = search.targets.load().await {
        tracing::warn!(%error, "could not read the redactions waiting for the search index; trying again");
        sleep(RETRY_REMOVALS).await;
    }
    let mut busy = RETRY_BUSY;
    loop {
        let done = search.drain_targets().await;
        let again = if search.applying.load(std::sync::atomic::Ordering::SeqCst) {
            let again = busy;
            busy = (busy * 2).min(RETRY_BUSY_MOST);
            again
        } else {
            busy = RETRY_BUSY;
            RETRY_REMOVALS
        };
        tokio::select! {
            changed = revision.changed() => if changed.is_err() { return },
            () = sleep(again), if !done => {}
        }
    }
}

/// Asks again for the pages of history a run that stopped left lost
/// (`TargetStore::lost_pages`), each holding its room, keeping what the
/// index has of it, until what the page says was redacted is recorded in
/// its place. Each room on its own, so that one whose homeserver does not
/// answer holds no other; a stop meanwhile leaves the page lost for the
/// next start.
async fn recover(active: Arc<Active>) {
    let search = &active.search;
    while let Err(error) = search.targets.load().await {
        tracing::warn!(%error, "could not read the redactions waiting for the search index; trying again");
        sleep(RETRY_REMOVALS).await;
    }
    let lost = loop {
        match search.targets.lost_pages().await {
            Ok(lost) => break lost,
            Err(error) => {
                tracing::warn!(%error, "could not read the pages of history a stop left; trying again");
                sleep(RETRY_REMOVALS).await;
            }
        }
    };
    {
        let mut rooms = HashMap::new();
        for page in &lost {
            *rooms.entry(page.room_id.clone()).or_insert(0) += 1;
        }
        *search.lost_rooms.lock().unwrap() = Some(rooms);
    }
    let mut walked: HashMap<String, WholeWalk> = HashMap::new();
    for page in &lost {
        walked.entry(page.room_id.clone()).or_default();
    }
    futures_util::future::join_all(
        lost.into_iter()
            .map(|lost| Box::pin(recover_page(&active, &walked[&lost.room_id], lost))),
    )
    .await;
}

/// Held by the walk through a room's whole history that stands for a lost
/// page of it: whether one that began in this run is through. That one read
/// what every page lost before could say, so it stands for all of the room's.
type WholeWalk = tokio::sync::Mutex<bool>;

/// How many refusals in a row of a lost page asked for again end the
/// asking: the room's history is walked from its newest event instead
/// (`targets::Rescan`), which a refusal from something in front of the
/// homeserver only makes take longer.
const RECOVER_REFUSALS: u32 = 5;

/// The longest pause between two tries of a lost page.
const RECOVER_LONGEST_PAUSE: Duration = Duration::from_secs(60);

/// The pause before a walk whose place the homeserver refused starts from the
/// newest event a second time, which every further time doubles: the page it
/// ends at may never come.
const RECOVER_RESTART_PAUSE: Duration = Duration::from_secs(10 * 60);
const RECOVER_LONGEST_RESTART_PAUSE: Duration = Duration::from_secs(6 * 60 * 60);

/// How long the walk waits before it starts again for the `restarts`th time.
fn restart_pause(restarts: u32) -> Duration {
    match restarts {
        0 | 1 => Duration::ZERO,
        _ => (RECOVER_RESTART_PAUSE * 2u32.pow((restarts - 2).min(10)))
            .min(RECOVER_LONGEST_RESTART_PAUSE),
    }
}

/// How much a homeserver's clock may be off, for a walk that stands for a
/// lost page (`targets::Rescan`).
const RECOVER_SKEW_MS: u64 = 10 * 60 * 1000;

/// What one step of finding a lost page again did.
enum Recovered {
    /// What the page says was redacted, to record in its place.
    Done(Vec<String>),
    /// The walk standing for it read a page and goes on.
    More,
}

/// Asks for one lost page again until what it says was redacted is
/// recorded in its place (`recover`). A page with a token, or a fetch of
/// the SDK's that names its place (a token, an event), is asked for again
/// as it was. One from the room's newest event is found by a walk from the
/// newest event now, past what it held (`targets::Rescan`): through the
/// room's history for a page of the index's, through the fetch's own list
/// for one of the SDK's. One that the homeserver refused
/// [`RECOVER_REFUSALS`] times in a row, or whose request is not known, is
/// found by a walk through the room's whole history from its newest event,
/// one for all of the room's (`walked`). The room stays held, and its index
/// kept, until then.
async fn recover_page(active: &Active, walked: &WholeWalk, lost: targets::LostPage) {
    let targets = &active.search.targets;
    let mut walk = match targets.rescan(lost.seq).await {
        Ok(Some(walk))
            if walk.room_id == lost.room_id
                && walk.token == lost.token
                && walk.origin == lost.path =>
        {
            Some(through_history(walk))
        }
        Ok(_) => None,
        Err(error) => {
            tracing::warn!(%error, room = %lost.room_id, "could not read where finding a lost page of history got to; it starts again");
            None
        }
    };
    let mut refusals = 0;
    if walk.is_none() {
        match lost.path.as_deref().map(replay_kind) {
            None if lost.token.is_none() => {
                walk = Some(targets::Rescan {
                    room_id: lost.room_id.clone(),
                    token: None,
                    origin: None,
                    endpoint: None,
                    from: None,
                    before: lost.at,
                    need: LARGE_PAGE,
                    seen: 0,
                });
            }
            None | Some(ReplayKind::Again) => {}
            Some(ReplayKind::Newest { need }) => {
                walk = Some(targets::Rescan {
                    room_id: lost.room_id.clone(),
                    token: None,
                    origin: lost.path.clone(),
                    endpoint: lost.path.clone(),
                    from: None,
                    before: lost.at,
                    need,
                    seen: 0,
                });
            }
            // Walked through the room's history, as one refused.
            Some(ReplayKind::Unknown) => refusals = RECOVER_REFUSALS,
        }
    }
    let mut pause = RETRY_PAUSE;
    let mut restarts = 0;
    let mut whole = None;
    // Whether the walk began at the newest event in this run.
    let mut anew = false;
    loop {
        if refusals >= RECOVER_REFUSALS {
            if walk.is_some() {
                restarts += 1;
                sleep(restart_pause(restarts)).await;
            }
            let started = start_walk(&lost, walk.take());
            if let Err(error) = targets.set_rescan(lost.seq, Some(&started)).await {
                tracing::debug!(%error, "could not keep where finding a lost page got to");
            }
            walk = Some(started);
            (pause, refusals) = (RETRY_PAUSE, 0);
        }
        if whole.is_none() && walk.as_ref().is_some_and(targets::Rescan::is_whole) {
            whole = Some(walked.lock().await);
        }
        let step = if whole.as_ref().is_some_and(|through| **through) {
            Ok(Recovered::Done(Vec::new()))
        } else {
            // In turn with the history fetch, as it asks the same homeserver.
            let server = active.client.homeserver().to_string();
            let mut turn = loop {
                if let Some(left) = held(&server, now_ms()) {
                    sleep(left).await;
                }
                let turn = pace::Turn::take(&server).await;
                // The page before this one may have been limited.
                if held(&server, now_ms()).is_none() {
                    break turn;
                }
            };
            let step = match &mut walk {
                None => replay_page(active, &lost, &mut turn)
                    .await
                    .map(Recovered::Done),
                Some(walk) => {
                    anew |= walk.from.is_none();
                    walk_page(active, walk, &mut turn).await
                }
            };
            hold_after(
                &server,
                now_ms(),
                step.as_ref().err().and_then(Option::as_ref),
            );
            step
        };
        match step {
            Ok(Recovered::Done(redacted)) => {
                match targets
                    .recovered(lost.seq, &lost.room_id, Some(redacted))
                    .await
                {
                    Ok(()) => {
                        if let Some(through) = &mut whole {
                            **through |= anew;
                        }
                        if let Some(rooms) = active.search.lost_rooms.lock().unwrap().as_mut()
                            && let Some(count) = rooms.get_mut(&lost.room_id)
                        {
                            *count -= 1;
                            if *count == 0 {
                                rooms.remove(&lost.room_id);
                            }
                        }
                        if walk.is_some()
                            && let Err(error) = targets.set_rescan(lost.seq, None).await
                        {
                            tracing::debug!(%error, "could not delete where finding a lost page got to");
                        }
                        active.search.wake.notify_one();
                        return;
                    }
                    Err(error) => {
                        tracing::warn!(%error, room = %lost.room_id, "could not record a page of history asked for again; trying again");
                    }
                }
            }
            Ok(Recovered::More) => {
                (pause, refusals) = (Duration::from_secs(1), 0);
                if let Some(walk) = &walk
                    && let Err(error) = targets.set_rescan(lost.seq, Some(walk)).await
                {
                    tracing::debug!(%error, "could not keep where finding a lost page got to");
                }
                continue;
            }
            Err(failure) => {
                if let Some(wait) = failure.as_ref().and_then(|f| f.wait_ms) {
                    pause = pause.max(Duration::from_millis(wait));
                }
                if failure.as_ref().is_some_and(|f| f.refused) {
                    refusals += 1;
                    if refusals >= RECOVER_REFUSALS {
                        tracing::info!(room = %lost.room_id, "a lost page of history is refused: the room's history is read again from its newest event");
                        continue;
                    }
                }
                tracing::info!(room = %lost.room_id, error = ?failure.map(|f| f.message), "could not ask again for a page of history a stop left; trying again");
            }
        }
        sleep(pause).await;
        pause = (pause * 2).min(RECOVER_LONGEST_PAUSE);
    }
}

/// How a lost fetch of the SDK's is asked for again, by its request.
#[derive(Debug, PartialEq)]
enum ReplayKind {
    /// As it was: it names its place, a token or an event.
    Again,
    /// A list paged back from the newest event, which has moved since:
    /// walked from the newest event now, past `need` events sent before it
    /// was asked for.
    Newest { need: u32 },
    /// Not known.
    Unknown,
}

/// See [`ReplayKind`]. A list asked for without a limit is walked past as
/// many events as a homeserver hands out at most.
fn replay_kind(path: &str) -> ReplayKind {
    let Ok(url) = url::Url::parse(&format!("https://homeserver.invalid{path}")) else {
        return ReplayKind::Unknown;
    };
    if path.is_empty() || !url.path().starts_with("/_matrix/") {
        return ReplayKind::Unknown;
    }
    let query = |key: &str| {
        url.query_pairs()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.into_owned())
    };
    let listed = url.path().ends_with("/messages")
        || url.path().ends_with("/threads")
        || url.path().contains("/relations/");
    if !listed || query("from").is_some() || query("dir").as_deref() == Some("f") {
        return ReplayKind::Again;
    }
    let need = query("limit")
        .and_then(|limit| limit.parse::<u32>().ok())
        .unwrap_or(PAGE)
        .clamp(1, 1000);
    ReplayKind::Newest { need }
}

/// The walk from the room's newest event that stands for `lost` once
/// asking for it, or for where its walk got to, was refused: a walk going
/// on starts again from the newest event; one that begins goes through the
/// room's whole history, to its first event.
fn start_walk(lost: &targets::LostPage, walk: Option<targets::Rescan>) -> targets::Rescan {
    if let Some(walk) = walk {
        return targets::Rescan {
            from: None,
            seen: 0,
            ..walk
        };
    }
    targets::Rescan {
        room_id: lost.room_id.clone(),
        token: lost.token.clone(),
        origin: lost.path.clone(),
        endpoint: None,
        from: None,
        // To the room's first event: a time an event says it was sent tells
        // nothing of where it is. Also where the index keeps nothing of the
        // room: the device may still keep a copy of an event of it (a pin,
        // a message replied to) that the lost page told deleted.
        before: 0,
        need: u32::MAX,
        seen: 0,
    }
}

/// A walk through the room's history kept by an earlier version, which
/// ended it on the first event sent before a time, or on its first page
/// (`need` 1): it goes on from where it got to, to the room's first event
/// (`start_walk`), as an event with an old time, or a page of events,
/// tells nothing of where the lost page's deletions are.
fn through_history(walk: targets::Rescan) -> targets::Rescan {
    if walk.endpoint.is_none() && walk.need == 1 {
        return targets::Rescan {
            before: 0,
            need: u32::MAX,
            seen: 0,
            ..walk
        };
    }
    walk
}

/// The lost page asked for again as it was, or longer where it was a short
/// one: what it says was redacted, or
/// why it could not be asked for (`None` while the account is not in the
/// room, which keeps it held).
async fn replay_page(
    active: &Active,
    lost: &targets::LostPage,
    turn: &mut pace::Turn,
) -> std::result::Result<Vec<String>, Option<FetchFailure>> {
    let room = joined_room(active, &lost.room_id)?;
    if let Some(path) = &lost.path {
        let answer = asked(turn, get_listed(active, path, None)).await?;
        return Ok(read_answer_targets(active, &room, path, &answer)
            .await
            .into_iter()
            .collect());
    }
    let response = asked(turn, async {
        page_of(
            &active.client,
            room.room_id(),
            lost.token.clone(),
            LARGE_PAGE,
        )
        .await
        .map_err(Some)
    })
    .await?;
    let (_, found) = page_targets(active, &room, &response.chunk).await;
    Ok(found.into_iter().collect())
}

/// One page of a walk standing for a lost page (`targets::Rescan`): its
/// targets are recorded before the walk moves on.
async fn walk_page(
    active: &Active,
    walk: &mut targets::Rescan,
    turn: &mut pace::Turn,
) -> std::result::Result<Recovered, Option<FetchFailure>> {
    let room = joined_room(active, &walk.room_id)?;
    let (found, next, times) = match &walk.endpoint {
        Some(path) => {
            let answer = asked(turn, get_listed(active, path, walk.from.as_deref())).await?;
            let next = ["end", "next_batch"]
                .iter()
                .find_map(|key| answer.get(*key).and_then(Value::as_str))
                .map(str::to_owned);
            let times: Vec<u64> = answer
                .get("chunk")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(latest_time)
                .collect();
            let found = read_answer_targets(active, &room, path, &answer).await;
            (found, next, times)
        }
        None => {
            let response = asked(turn, async {
                page_of(&active.client, room.room_id(), walk.from.clone(), PAGE)
                    .await
                    .map_err(Some)
            })
            .await?;
            let times = response
                .chunk
                .iter()
                .map(|event| {
                    event
                        .get_field::<u64>("origin_server_ts")
                        .ok()
                        .flatten()
                        .unwrap_or(u64::MAX)
                })
                .collect();
            let (_, found) = page_targets(active, &room, &response.chunk).await;
            (found, response.end, times)
        }
    };
    if next.is_some() && next == walk.from {
        return Err(Some(FetchFailure {
            refused: true,
            ..FetchFailure::from("The homeserver gave the same page of history again.".to_owned())
        }));
    }
    active
        .search
        .targets
        .record_many(&[(walk.room_id.clone(), found.into_iter().collect())])
        .await
        .map_err(|error| Some(FetchFailure::from(error)))?;
    let older = times
        .into_iter()
        .filter(|ts| ts.saturating_add(RECOVER_SKEW_MS) < walk.before)
        .count();
    walk.seen = walk
        .seen
        .saturating_add(u32::try_from(older).unwrap_or(u32::MAX));
    if walk.seen >= walk.need || next.is_none() {
        return Ok(Recovered::Done(Vec::new()));
    }
    walk.from = next;
    Ok(Recovered::More)
}

/// What `request` got from the homeserver, told to `turn`.
async fn asked<T>(
    turn: &mut pace::Turn,
    request: impl std::future::Future<Output = std::result::Result<T, Option<FetchFailure>>>,
) -> std::result::Result<T, Option<FetchFailure>> {
    turn.asking();
    let answer = request.await;
    turn.came(match &answer {
        Ok(_) => true,
        Err(failure) => !failure.as_ref().is_some_and(|f| f.unanswered),
    });
    answer
}

/// The room `room_id` while the account is in it.
fn joined_room(active: &Active, room_id: &str) -> std::result::Result<Room, Option<FetchFailure>> {
    let room = active
        .client
        .get_room(&update_room_id(room_id))
        .ok_or(None)?;
    if not_there(Some(&room)).is_some() {
        return Err(None);
    }
    Ok(room)
}

/// When an event of a list was last added to: its own time, or that of
/// the latest event of its thread, which orders a list of threads; the
/// latest of them. An event with no time counts as new.
fn latest_time(event: &Value) -> u64 {
    let own = event.get("origin_server_ts").and_then(Value::as_u64);
    let thread = event
        .pointer("/unsigned/m.relations/m.thread/latest_event/origin_server_ts")
        .and_then(Value::as_u64);
    match (own, thread) {
        (Some(own), thread) => own.max(thread.unwrap_or(0)),
        (None, _) => u64::MAX,
    }
}

/// Asks the homeserver for `path` (a path and query), from `from` where
/// given in place of the query's own, as the account, once.
async fn get_listed(
    active: &Active,
    path: &str,
    from: Option<&str>,
) -> std::result::Result<Value, Option<FetchFailure>> {
    let url = url::Url::parse(&format!("https://homeserver.invalid{path}"))
        .map_err(|_| Some(FetchFailure::from("The request cannot be read.".to_owned())))?;
    let mut query: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| from.is_none() || key != "from")
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    if let Some(from) = from {
        query.push(("from".to_owned(), from.to_owned()));
    }
    let sent = active.send_raw(
        matrix_sdk::reqwest::Method::GET,
        url.path(),
        Some(&query),
        None,
    );
    let answer = matrix_sdk::timeout::timeout(sent, PAGE_DEADLINE)
        .await
        .map_err(|_| {
            Some(FetchFailure {
                unanswered: true,
                ..FetchFailure::from("The homeserver did not answer in time.".to_owned())
            })
        })?;
    // Something in front of the homeserver may answer in its place.
    if answer
        .as_ref()
        .is_ok_and(|answer| !answers_request(path, answer))
    {
        return Err(Some(FetchFailure {
            unanswered: true,
            ..FetchFailure::from("The homeserver's answer cannot be read.".to_owned())
        }));
    }
    answer.map_err(|error| {
        let status = error.matrix.as_ref().map(|m| m.status);
        Some(FetchFailure {
            unanswered: error.code == ErrorCode::Network || not_up_to_it(status),
            limited: error
                .matrix
                .as_ref()
                .is_some_and(|m| m.status == 429 || m.errcode == "M_LIMIT_EXCEEDED"),
            wait_ms: error
                .matrix
                .as_ref()
                .and_then(|m| m.retry_after_ms)
                .map(u64::from),
            // What names an event that is no longer there is refused too.
            refused: matches!(status, Some(400 | 404)),
            message: error.message,
        })
    })
}

/// What the events of an answer about `room` say was redacted
/// ([`answer_targets`]), as they came and, where encrypted, as they
/// decrypt.
async fn read_answer_targets(
    active: &Active,
    room: &Room,
    request: &str,
    answer: &Value,
) -> std::collections::BTreeSet<String> {
    let rules = room.clone_info().room_version_rules_or_default().redaction;
    let mut found: std::collections::BTreeSet<String> = answer_targets(request, answer, &rules)
        .into_iter()
        .map(|id| id.to_string())
        .collect();
    let sealed: Vec<Raw<AnyTimelineEvent>> = answer_events(request, answer)
        .into_iter()
        .filter(|event| is_sealed(event))
        .filter_map(|event| serde_json::value::to_raw_value(event).ok())
        .map(Raw::from_json)
        .collect();
    if !sealed.is_empty() {
        for (_, change) in read_page(active, room, &sealed).await {
            if let Some(Change::Redaction { event_id, .. }) = change {
                found.insert(event_id);
            }
        }
    }
    found
}

/// Moves the revision whenever the SDK says the account's membership of a
/// room changed: a read the room was in is not shown any more, whatever
/// the room's state is by the time the page looks.
async fn memberships(active: Arc<Active>) {
    use matrix_sdk_base::RoomInfoNotableUpdateReasons;
    let mut updates = active.client.room_info_notable_update_receiver();
    loop {
        match updates.recv().await {
            Ok(update) => {
                if update
                    .reasons
                    .contains(RoomInfoNotableUpdateReasons::MEMBERSHIP)
                {
                    active.search.narrowed();
                }
            }
            Err(broadcast::error::RecvError::Lagged(_)) => active.search.narrowed(),
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}

/// Moves what the sync brings into `feed` from the start, while `then`
/// runs: the broadcast lets go of what a slow reader has not read, and
/// opening the index can take a while. A sync read before the index's
/// cuts are known is taken as from before every cut (`Op::Apply::seen`),
/// which leaves out more, never less.
async fn feeding<T>(
    feed: &Feed,
    updates: broadcast::Receiver<Arc<RoomUpdates>>,
    search: &SearchIndex,
    me: &OwnedUserId,
    seen: impl Fn() -> (u64, Choice),
    then: impl std::future::Future<Output = T>,
) -> T {
    futures_util::join!(drain(feed, updates, search, me, seen), then).1
}

/// What the sync brought and the index has not taken in yet, in order.
#[derive(Default)]
struct Feed {
    queue: Mutex<VecDeque<Received>>,
    /// Some updates were let go: the queue was full.
    lost: std::sync::atomic::AtomicBool,
    /// The rooms they brought something of.
    lost_rooms: Mutex<HashSet<String>>,
    /// The sync is over: nothing more comes.
    closed: std::sync::atomic::AtomicBool,
    ready: Notify,
}

/// One sync's updates, with the cut and the account's choice to index they
/// were received under.
struct Received {
    updates: Arc<RoomUpdates>,
    /// The rooms left, for a sync past the limit whose `updates` were let
    /// go.
    left: Vec<String>,
    seen: u64,
    choice: Choice,
    /// Holds the rooms left of every sync past the limit since the last
    /// one taken whole.
    overflow: bool,
}

/// The most syncs written to the index in one go, and the most events
/// they bring between them: each write costs a transaction, which on the
/// web costs about as much as a hundred messages.
const BATCH_SYNCS: usize = 50;
const BATCH_EVENTS: usize = 1000;

/// Takes the next sync from `queue`, with the syncs after it that can be
/// written with it, while the index was slow: those read under the same
/// cut and choice to index. A sync with rooms left, or past the limit,
/// goes alone, since what comes after it in a room it left must be written
/// after its departure.
fn take_batch(queue: &mut VecDeque<Received>) -> Vec<Received> {
    let alone = |r: &Received| r.overflow || !r.left.is_empty() || !r.updates.left.is_empty();
    let events = |r: &Received| -> usize {
        r.updates
            .joined
            .values()
            .map(|update| update.timeline.events.len())
            .sum()
    };
    let Some(first) = queue.pop_front() else {
        return Vec::new();
    };
    let (seen, choice, lone) = (first.seen, first.choice, alone(&first));
    let mut total = events(&first);
    let mut batch = vec![first];
    while !lone && batch.len() < BATCH_SYNCS {
        let Some(next) = queue.front() else { break };
        if alone(next) || next.seen != seen || next.choice != choice {
            break;
        }
        total += events(next);
        if total > BATCH_EVENTS {
            break;
        }
        batch.extend(queue.pop_front());
    }
    batch
}

/// The redactions one sync brings, in every room: redaction events, and
/// copies handed over already redacted, sealed or not.
fn redactions_of(updates: &RoomUpdates, me: &OwnedUserId) -> Vec<Change> {
    let of_events =
        |room_id: &str, events: &[matrix_sdk::deserialized_responses::TimelineEvent]| {
            events
                .iter()
                .filter_map(|event| read_event(room_id, &raw_value(event.raw())?, me))
                .filter(|change| matches!(change, Change::Redaction { .. }))
                .collect::<Vec<_>>()
        };
    let mut redactions = Vec::new();
    for (room_id, update) in &updates.joined {
        redactions.extend(of_events(room_id.as_str(), &update.timeline.events));
    }
    for (room_id, update) in &updates.left {
        redactions.extend(of_events(room_id.as_str(), &update.timeline.events));
    }
    redactions
}

/// Moves what each sync brings into `feed` as it comes: the SDK keeps only
/// a few syncs' worth for a reader that falls behind, and writing to the
/// index can take a while. Its redactions are recorded as targets first,
/// whatever becomes of the rest.
async fn drain(
    feed: &Feed,
    mut updates: broadcast::Receiver<Arc<RoomUpdates>>,
    search: &SearchIndex,
    me: &OwnedUserId,
    seen: impl Fn() -> (u64, Choice),
) {
    use std::sync::atomic::Ordering;
    loop {
        match updates.recv().await {
            Ok(updates) => {
                let (seen, choice) = seen();
                if !search.targets.sync_kept() {
                    search.record_targets(&redactions_of(&updates, me)).await;
                }
                let mut queue = feed.queue.lock().unwrap();
                // Past the limit a sync keeps only the rooms left, read as
                // the index takes them.
                if queue.len() < QUEUED_UPDATES {
                    queue.push_back(Received {
                        updates,
                        left: Vec::new(),
                        seen,
                        choice,
                        overflow: false,
                    });
                } else {
                    feed.lost.store(true, Ordering::Relaxed);
                    feed.lost_rooms.lock().unwrap().extend(
                        updates
                            .joined
                            .iter()
                            .filter(|(_, update)| {
                                update.timeline.limited || !update.timeline.events.is_empty()
                            })
                            .map(|(room_id, _)| room_id.to_string()),
                    );
                    let left: Vec<String> = updates.left.keys().map(ToString::to_string).collect();
                    // One entry gathers them, in order: the queue stays the
                    // same length however long the index is slow.
                    match queue.back_mut() {
                        Some(last) if last.overflow => {
                            for room in left {
                                if !last.left.contains(&room) {
                                    last.left.push(room);
                                }
                            }
                        }
                        _ => queue.push_back(Received {
                            left,
                            updates: Arc::new(RoomUpdates::default()),
                            seen,
                            choice,
                            overflow: true,
                        }),
                    }
                }
            }
            Err(broadcast::error::RecvError::Lagged(_)) => {
                feed.lost.store(true, Ordering::Relaxed);
            }
            Err(broadcast::error::RecvError::Closed) => {
                feed.closed.store(true, Ordering::Relaxed);
                feed.ready.notify_one();
                return;
            }
        }
        feed.ready.notify_one();
    }
}

/// Takes in what each sync brings, from `feed`.
async fn take_in(active: &Arc<Active>, feed: &Feed) {
    use std::sync::atomic::Ordering;
    let search = &active.search;
    let started = now_ms();
    // Unknown until the crypto store has this device; meanwhile the start
    // of this feed stands in, which leaves out more, never less.
    let mut created = device_creation(&active.client).await;
    *search.cutoff.lock().unwrap() = Some(created.unwrap_or(started));
    let mut settled = search.settled.subscribe();
    loop {
        // Until the account's choice is known nothing is written: what comes
        // meanwhile waits in the feed.
        if !*settled.borrow_and_update() {
            tokio::select! {
                changed = settled.changed() => if changed.is_err() { return },
                () = feed.ready.notified() => if feed.closed.load(Ordering::Relaxed) { return },
            }
            continue;
        }
        // What was let go, or could not be written, is fetched again. Before
        // the next batch, whose heads would move past it.
        let lost = feed.lost.swap(false, Ordering::Relaxed);
        if lost || !search.missed.lock().unwrap().is_empty() {
            tracing::warn!("the search index fell behind the sync, and missed some of it");
            let rooms = std::mem::take(&mut *feed.lost_rooms.lock().unwrap());
            if !search.indexing() {
                search.missed.lock().unwrap().clear();
            } else if lost {
                let rooms = rooms.into_iter().filter(|room_id| takes(active, room_id));
                search.missed.lock().unwrap().extend(rooms);
                search.fill_picked().await;
            } else {
                search.fill_missed().await;
            }
        }
        let batch = take_batch(&mut feed.queue.lock().unwrap());
        let Some((seen, choice)) = batch.first().map(|first| (first.seen, first.choice)) else {
            if feed.closed.load(Ordering::Relaxed) {
                return;
            }
            feed.ready.notified().await;
            continue;
        };
        let mut changes = Vec::new();
        // The index writes text only under the choice it was received
        // under (`Op::Apply::choice`); this only spares the work.
        let enabled = search.is_enabled();
        if enabled && created.is_none() {
            created = device_creation(&active.client).await;
            *search.cutoff.lock().unwrap() = Some(created.unwrap_or(started));
        }
        let cutoff = created.unwrap_or(started);
        let mut heads = Vec::new();
        let mut gaps = false;
        let mut joined = Vec::new();
        let mut left = Vec::new();
        for Received {
            updates,
            left: gone,
            ..
        } in batch
        {
            left.extend(gone);
            left.extend(updates.left.keys().map(ToString::to_string));
            // A room the index has as left that the sync has the account in
            // again takes text again: its last cut keeps out what was read
            // before it.
            {
                let closed = search.closed.lock().unwrap();
                joined.extend(
                    updates
                        .joined
                        .keys()
                        .filter(|room_id| closed.contains(room_id.as_str()))
                        .map(ToString::to_string),
                );
            }
            for (room_id, update) in &updates.joined {
                let room_id = room_id.as_str();
                let picked = search.is_picked(room_id);
                if !enabled || !takes(active, room_id) {
                    continue;
                }
                // A gap is recorded against the head before the events below
                // move it, in the same write: a limited timeline with no
                // events still leaves its mark. If it cannot be, the head
                // stays where it was, and what is missing is fetched from
                // there. A room not picked has its gaps too: a sync that
                // brings only the newest of several messages (sliding sync
                // often does) leaves the others to be fetched, back to the
                // head or to when this device was made. The head of a room
                // something was missed of waits for its gap, too.
                let mut moves_head = !search.missed.lock().unwrap().contains(room_id);
                if update.timeline.limited {
                    let brought = update
                        .timeline
                        .events
                        .iter()
                        .filter_map(|event| event.event_id().map(|id| id.to_string()))
                        .collect();
                    let recorded = search
                        .change(Op::AddGap {
                            room_id: room_id.to_owned(),
                            token: update.timeline.prev_batch.clone(),
                            brought,
                        })
                        .await;
                    if recorded.is_err() {
                        moves_head = false;
                        search.missed.lock().unwrap().insert(room_id.to_owned());
                    }
                    gaps = true;
                }
                for event in &update.timeline.events {
                    let Some(event) = raw_value(event.raw()) else {
                        continue;
                    };
                    if moves_head && let Some(head) = head_of(room_id, &event) {
                        heads.push(head);
                    }
                    let Some(change) = read_event(room_id, &event, &active.user_id) else {
                        continue;
                    };
                    // Recorded as a target when it came (`drain`).
                    if matches!(change, Change::Redaction { .. }) {
                        continue;
                    }
                    let ts = event.get("origin_server_ts").and_then(Value::as_u64);
                    if taken_live(&change, ts, picked, cutoff) {
                        changes.push(change);
                    }
                }
            }
        }
        search
            .apply(changes, heads, None, joined, seen, Some(choice))
            .await;
        // After the text of the same sync, which the room took before it
        // was left.
        for room_id in left {
            search.left(&room_id).await;
        }
        if gaps {
            search.wake.notify_one();
        }
    }
}

/// Whether what is said in the room goes into the index as it comes: it is
/// encrypted, or picked.
fn takes(active: &Active, room_id: &str) -> bool {
    active.search.is_picked(room_id)
        || active
            .client
            .get_room(&update_room_id(room_id))
            .is_some_and(|room| room.encryption_state().is_encrypted())
}

fn update_room_id(room_id: &str) -> matrix_sdk::ruma::OwnedRoomId {
    matrix_sdk::ruma::OwnedRoomId::try_from(room_id).expect("the SDK gave a valid room ID")
}

/// What a page of history changes. Events this device cannot read are read
/// at once with the keys it has, and once more a moment later with what the
/// backup had.
async fn read_page(
    active: &Active,
    room: &Room,
    chunk: &[Raw<AnyTimelineEvent>],
) -> Vec<(Value, Option<Change>)> {
    let room_id = room.room_id().as_str();
    let mut events: Vec<(Value, &Raw<AnyTimelineEvent>)> = chunk
        .iter()
        .filter_map(|raw| Some((raw_value(raw)?, raw)))
        .collect();
    let decrypt = async |events: &mut Vec<(Value, &Raw<AnyTimelineEvent>)>| {
        for (event, source) in events.iter_mut() {
            if !is_sealed(event) {
                continue;
            }
            if let Ok(read) = room.decrypt_event(source.cast_ref_unchecked(), None).await
                && let Some(read) = raw_value(read.raw())
                && !is_sealed(&read)
            {
                *event = read;
            }
        }
    };
    decrypt(&mut events).await;
    // A key this device lacks may be in the account's backup, and the
    // failed attempt asked for it.
    if events.iter().any(|(event, _)| is_sealed(event))
        && active.client.encryption().backups().are_enabled().await
    {
        sleep(BACKUP_WAIT).await;
        decrypt(&mut events).await;
    }
    events
        .into_iter()
        .map(|(event, _)| {
            let change = read_event(room_id, &event, &active.user_id);
            (event, change)
        })
        .collect()
}

/// Why a page of history could not be fetched.
fn not_there(room: Option<&Room>) -> Option<String> {
    match room.map(|room| room.state()) {
        None => Some("This account is not in the room.".to_owned()),
        Some(RoomState::Joined) => None,
        Some(_) => Some("This account is not in the room.".to_owned()),
    }
}

/// Asks the homeserver for one page of a room's history from `token`,
/// backwards: a homeserver that does not answer gets the job's
/// back-off, and one that limits the rate holds every room of every
/// account of that homeserver here (`HOLDS`),
/// rather than the SDK waiting it out behind the scenes. A connection that
/// drops before the answer is not the homeserver's answer: the page is
/// asked for again, on a new connection, once (`resend_pause`) before it
/// counts as failed.
async fn page_of(
    client: &matrix_sdk::Client,
    room_id: &matrix_sdk::ruma::RoomId,
    token: Option<String>,
    limit: u32,
) -> std::result::Result<get_message_events::v3::Response, FetchFailure> {
    let mut resends = crate::error::RESENDS.iter().take(1);
    loop {
        let mut request =
            get_message_events::v3::Request::new(room_id.to_owned(), Direction::Backward);
        request.from = token.clone();
        request.limit = limit.into();
        let asked = Instant::now();
        let sent = client
            .send(request)
            .with_request_config(super::auth::at_once().timeout(PAGE_DEADLINE).costly())
            .into_future();
        let error = match matrix_sdk::timeout::timeout(sent, PAGE_DEADLINE).await {
            Err(_) => {
                return Err(FetchFailure {
                    unanswered: true,
                    ..FetchFailure::from(crate::error::NO_ANSWER_IN_TIME.to_owned())
                });
            }
            Ok(Ok(page)) => return Ok(page),
            Ok(Err(error)) => error,
        };
        if crate::error::dropped(&error)
            && let Some(wait) = resends.next()
        {
            tracing::debug!(%room_id, "the connection dropped before a page of history came; asking again");
            let ran = Instant::now().saturating_duration_since(asked);
            matrix_sdk::sleep::sleep(crate::error::resend_pause(*wait, ran)).await;
            continue;
        }
        let dropped = crate::error::dropped(&error);
        let error = crate::error::IntoBackendError::into_backend_error(error);
        return Err(FetchFailure {
            unanswered: dropped
                || error.code == ErrorCode::Network
                || not_up_to_it(error.matrix.as_ref().map(|m| m.status)),
            limited: error
                .matrix
                .as_ref()
                .is_some_and(|m| m.status == 429 || m.errcode == "M_LIMIT_EXCEEDED"),
            wait_ms: error
                .matrix
                .as_ref()
                .and_then(|m| m.retry_after_ms)
                .map(u64::from),
            refused: error.matrix.as_ref().is_some_and(|m| m.status == 400),
            message: error.message,
        });
    }
}

/// Whether `answer` is what the endpoint of `request` (its path, with its
/// query) answers with, so that a deletion missing from it was not told.
fn answers_request(request: &str, answer: &Value) -> bool {
    let path = request.split('?').next().unwrap_or(request);
    let rest = path.split_once("/rooms/").map_or("", |(_, rest)| rest);
    match rest.split('/').nth(1) {
        Some("messages" | "threads" | "members" | "relations") => {
            answer.get("chunk").is_some_and(Value::is_array)
        }
        Some("context") => answer.get("event").is_some_and(Value::is_object),
        Some("event") => answer.get("event_id").is_some_and(Value::is_string),
        _ => answer.is_object() || answer.is_array(),
    }
}

/// The events an answer about a room holds where the endpoint asked
/// (`request`: its path, with its query) puts them: an event
/// (`/event/{id}`, `/state/{type}/{key}?format=event`), a context's center,
/// its sides and state, a page's `chunk` and `state` (`/messages`,
/// `/relations/…`, `/threads`, `/members`), a room's state (`/state`). Any
/// other answer holds none: what a state event or an account's data says
/// in its content is the sender's, never evidence of a deletion, whatever
/// it is shaped like.
fn answer_events<'a>(request: &str, answer: &'a Value) -> Vec<&'a Value> {
    let is_event = |value: &Value| {
        value.get("event_id").is_some_and(Value::is_string)
            && value.get("type").is_some_and(Value::is_string)
    };
    let (path, query) = request.split_once('?').unwrap_or((request, ""));
    let Some((_, rest)) = path.split_once("/rooms/") else {
        return Vec::new();
    };
    let parts: Vec<&str> = rest.split('/').skip(1).collect();
    let as_event = |query: &str| {
        url::form_urlencoded::parse(query.as_bytes())
            .any(|(key, value)| key == "format" && value == "event")
    };
    let (whole, lists, singles): (bool, &[&str], &[&str]) = match parts.as_slice() {
        ["event", _] => (true, &[], &[]),
        ["state", _, ..] if as_event(query) => (true, &[], &[]),
        ["state"] | ["state", ""] => (false, &[], &[]),
        ["context", _] => (
            false,
            &["events_before", "events_after", "state"],
            &["event"],
        ),
        ["messages"] | ["threads"] | ["members"] => (false, &["chunk", "state"], &[]),
        ["relations", ..] => (false, &["chunk"], &["original_event"]),
        _ => return Vec::new(),
    };
    let mut events = Vec::new();
    if whole {
        if is_event(answer) {
            events.push(answer);
        }
        return events;
    }
    if let Value::Array(items) = answer {
        events.extend(items.iter().filter(|item| is_event(item)));
        return events;
    }
    for key in lists {
        if let Some(items) = answer.get(*key).and_then(Value::as_array) {
            events.extend(items.iter().filter(|item| is_event(item)));
        }
    }
    for key in singles {
        if let Some(event) = answer.get(*key).filter(|event| is_event(event)) {
            events.push(event);
        }
    }
    events
}

/// What the events of an answer about a room say was redacted
/// ([`answer_events`]), their server bundles included.
fn answer_targets(
    request: &str,
    answer: &Value,
    rules: &matrix_sdk::ruma::room_version_rules::RedactionRules,
) -> std::collections::BTreeSet<matrix_sdk::ruma::OwnedEventId> {
    let mut found = std::collections::BTreeSet::new();
    for event in answer_events(request, answer) {
        if let Ok(raw) = serde_json::value::to_raw_value(event) {
            targets_of_json(&raw, rules, &mut found);
        }
    }
    found
}

/// How many waiting redaction targets a reader asks for at first, for the
/// event it shows (`Active::as_known_here`): as many again, ten times over,
/// while the answer is full, up to [`WAITING_LOOKUP_MAX`]. Asked for all at
/// once, every message a page showed in the browser took seconds.
const WAITING_LOOKUP: usize = 10_000;

/// More than the SDK keeps, its targets and one invalidation for each room
/// together (`targets::CAP`): all of them.
const WAITING_LOOKUP_MAX: usize = 10 * targets::CAP;

/// `raw`, an event of `room`, as its redaction leaves it, by the room's
/// rules; with the envelope only where those cannot be applied to it.
/// What a reader shows of `raw`, an event of `room` as the SDK's copies
/// hold it (see [`Active::as_known_here`]), for readers that hold the search
/// index but not the account, such as the reply resolver.
pub(crate) async fn known_here(search: &SearchIndex, room: &matrix_sdk::Room, raw: Value) -> Value {
    if super::mentions::redacted(&raw) {
        return raw;
    }
    let Some(id) = raw
        .get("event_id")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return raw;
    };
    let edit = raw
        .pointer("/unsigned/m.relations/m.replace/event_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let ids: Vec<String> = std::iter::once(id.clone()).chain(edit.clone()).collect();
    let Some(known) = known_redacted(search, room, ids).await else {
        return homeserver_copy(room, &id, raw).await;
    };
    if known.contains(&id) {
        return redacted_form(room, raw);
    }
    let mut raw = raw;
    if let Some(edit) = edit
        && known.contains(&edit)
        && let Some(relations) = raw
            .pointer_mut("/unsigned/m.relations")
            .and_then(Value::as_object_mut)
    {
        relations.remove("m.replace");
    }
    raw
}

/// Which of `ids` of `room` this device knows redacted beyond the SDK's
/// copies: what a redaction target waiting for the index names, and what
/// the index knows. `None` where that cannot be told: the index does not
/// answer, the targets cannot be read, one names the whole room or
/// everything, or the index applied an invalidation of the room, whose
/// deletions are not known one by one. The targets waiting are read first,
/// then the index: the drainer applies a target to the index before it
/// lets go of it, so one that left the targets after they were read is in
/// the index when it is read. A room not withheld when the targets would
/// be read has none waiting.
pub(crate) async fn known_redacted(
    search: &SearchIndex,
    room: &matrix_sdk::Room,
    ids: Vec<String>,
) -> Option<HashSet<String>> {
    if ids.is_empty() {
        return Some(HashSet::new());
    }
    let room_id = room.room_id().as_str();
    let mut known = HashSet::new();
    if search
        .targets
        .pending_rooms()
        .is_none_or(|pending| pending.contains(room_id))
    {
        // A page or fetch a stop left may have been all that told of a
        // deletion here: until it was found again, nothing is known.
        // At a start, read here if the recovery has not yet.
        if search.lost_rooms.lock().unwrap().is_none() {
            lost_rooms_now(search).await;
        }
        if search
            .lost_rooms
            .lock()
            .unwrap()
            .as_ref()
            .is_none_or(|rooms| rooms.contains_key(room_id))
        {
            return None;
        }
        known.extend(waiting_targets(&room.client(), room.room_id(), &ids).await?);
    }
    #[cfg(test)]
    {
        let between = search.known_between.lock().unwrap().take();
        if let Some((reached, resume)) = between {
            reached.notify_one();
            resume.notified().await;
        }
        if search
            .tombstones_fail
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return None;
        }
    }
    let op = Op::Redacted {
        room_id: room_id.to_owned(),
        event_ids: ids,
    };
    known.extend(tombstones(search.run(op).await)?);
    let invalidated = Op::Invalidated {
        room_id: room_id.to_owned(),
    };
    match search.run(invalidated).await {
        Ok(Reply::Count(0)) | Err(IndexError::Unavailable(IndexUnavailable::NoStorage)) => {}
        _ => return None,
    }
    Some(known)
}

/// Reads which rooms the pages and fetches a stop left hold
/// (`SearchIndex::lost_rooms`), unless the recovery did meanwhile.
async fn lost_rooms_now(search: &SearchIndex) {
    if search.targets.load().await.is_err() {
        return;
    }
    let Ok(lost) = search.targets.lost_pages().await else {
        return;
    };
    let mut rooms = HashMap::new();
    for page in &lost {
        *rooms.entry(page.room_id.clone()).or_insert(0) += 1;
    }
    let mut known = search.lost_rooms.lock().unwrap();
    if known.is_none() {
        *known = Some(rooms);
    }
}

/// The homeserver's copy of `id`, for a reader that cannot be told whether
/// `raw`, the copy here, was redacted: what the fetch says was redacted is
/// written down for the index as any fetch's is. `raw` as its redaction
/// would leave it where there is no such copy.
async fn homeserver_copy(room: &matrix_sdk::Room, id: &str, raw: Value) -> Value {
    let fetched = match matrix_sdk::ruma::EventId::parse(id) {
        Ok(event_id) => room
            .event(
                &event_id,
                Some(super::auth::at_once().timeout(Duration::from_secs(10))),
            )
            .await
            .ok(),
        Err(_) => None,
    };
    match fetched.and_then(|event| raw_value(event.raw())) {
        Some(fresh) if fresh.get("event_id").and_then(Value::as_str) == Some(id) => fresh,
        _ => redacted_form(room, raw),
    }
}

/// Which of `ids` of `room_id` a redaction target waiting for the index
/// names, all of them read; `None` where that cannot be told: they cannot
/// be read, or one names the whole room, or everything.
async fn waiting_targets(
    client: &matrix_sdk::Client,
    room_id: &matrix_sdk::ruma::RoomId,
    ids: &[String],
) -> Option<HashSet<String>> {
    use matrix_sdk_base::store::redaction_targets::RedactionTargetKind;
    let mut limit = WAITING_LOOKUP;
    let targets = loop {
        match client.redaction_targets().read(limit).await {
            Ok(targets) if targets.len() < limit => break targets,
            // Some may not have been read.
            Ok(_) if limit < WAITING_LOOKUP_MAX => limit = (limit * 10).min(WAITING_LOOKUP_MAX),
            Ok(_) => return None,
            Err(error) => {
                tracing::warn!(%error, "could not read the redactions waiting for the search index");
                return None;
            }
        }
    };
    let mut known = HashSet::new();
    for target in targets {
        match (target.room_id, target.kind) {
            (_, RedactionTargetKind::Everything) => return None,
            (Some(room), RedactionTargetKind::Room) if room == room_id => return None,
            (Some(room), RedactionTargetKind::Event(id))
                if room == room_id && ids.iter().any(|wanted| wanted == id.as_str()) =>
            {
                known.insert(id.to_string());
            }
            _ => {}
        }
    }
    Some(known)
}

fn redacted_form(room: &matrix_sdk::Room, raw: Value) -> Value {
    use matrix_sdk::ruma::{CanonicalJsonObject, canonical_json::redact};
    let rules = room.clone_info().room_version_rules_or_default().redaction;
    let redacted = serde_json::from_value::<CanonicalJsonObject>(raw.clone())
        .ok()
        .and_then(|object| redact(object, &rules, None).ok())
        .and_then(|object| serde_json::to_value(object).ok());
    redacted.unwrap_or_else(|| {
        let mut envelope = serde_json::Map::new();
        for key in [
            "event_id",
            "type",
            "room_id",
            "sender",
            "origin_server_ts",
            "state_key",
        ] {
            if let Some(value) = raw.get(key) {
                envelope.insert(key.to_owned(), value.clone());
            }
        }
        envelope.insert("content".to_owned(), Value::Object(serde_json::Map::new()));
        Value::Object(envelope)
    })
}

/// What a page of history says was redacted, its bundled events' included,
/// as it came and as it decrypts, with the page as read.
async fn page_targets(
    active: &Active,
    room: &Room,
    chunk: &[Raw<AnyTimelineEvent>],
) -> (
    Vec<(Value, Option<Change>)>,
    std::collections::BTreeSet<String>,
) {
    let rules = room.clone_info().room_version_rules_or_default().redaction;
    let mut found = std::collections::BTreeSet::new();
    for raw in chunk {
        targets_of_json(raw.json(), &rules, &mut found);
    }
    let page = read_page(active, room, chunk).await;
    let mut redacted: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for (event, change) in &page {
        if let Ok(raw) = serde_json::value::to_raw_value(event) {
            targets_of_json(&raw, &rules, &mut found);
        }
        if let Some(Change::Redaction { event_id, .. }) = change {
            redacted.insert(event_id.clone());
        }
    }
    redacted.extend(found.into_iter().map(|id| id.to_string()));
    (page, redacted)
}

/// Fetches one page of a job, in a turn of its own.
#[cfg(test)]
async fn fetch(active: &Active, job: &Job) -> std::result::Result<(), FetchFailure> {
    let mut turn = pace::Turn::take(active.client.homeserver().as_str()).await;
    fetch_in(active, job, &mut turn).await
}

/// Fetches one page of a job in `turn`.
async fn fetch_in(
    active: &Active,
    job: &Job,
    turn: &mut pace::Turn,
) -> std::result::Result<(), FetchFailure> {
    let seen = active.search.seen();
    let (room_id, token, epoch) = match job {
        Job::Back {
            room_id,
            token,
            epoch,
        } => (room_id, token, *epoch),
        Job::Gap {
            room_id,
            token,
            epoch,
            ..
        } => (room_id, token, *epoch),
    };
    let room = active.client.get_room(&update_room_id(room_id));
    if let Some(error) = not_there(room.as_ref()) {
        return Err(error.into());
    }
    let room = room.expect("checked above");
    // What the page says was redacted, its bundled events' included, as it
    // came and as it decrypts, is recorded before anything decides what of
    // the page is written: past its stop, or for a job called off. A run
    // that stops before kept nothing of the page, and its job did not
    // advance: the next start fetches the same page again. Its intent then
    // stands for nothing, and is dropped.
    let targets = &active.search.targets;
    let intent = targets.begin_fetch(room_id, token.as_deref()).await?;
    #[cfg(test)]
    active.search.fetch_step("asked").await;
    turn.asking();
    // What a sync skipped is mostly less than a page.
    let limit = match job {
        Job::Back { .. } => turn.page_size(),
        Job::Gap { .. } => PAGE,
    };
    let response = page_of(&active.client, room.room_id(), token.clone(), limit).await;
    turn.came(
        response
            .as_ref()
            .err()
            .is_none_or(|failure| !failure.unanswered),
    );
    let response = match response {
        Ok(response) => response,
        Err(failure) => {
            targets.finish_fetch(intent, room_id, Vec::new()).await?;
            return Err(failure);
        }
    };
    #[cfg(test)]
    active.search.fetch_step("answered").await;
    let (page, redacted) = page_targets(active, &room, &response.chunk).await;
    #[cfg(test)]
    active.search.fetch_step("read").await;
    #[cfg(test)]
    if active.search.fetch_write_fails() {
        return Err("the redactions could not be written".to_owned().into());
    }
    targets
        .finish_fetch(intent, room_id, redacted.into_iter().collect())
        .await?;
    #[cfg(test)]
    active.search.fetch_step("kept").await;
    // The first page from a room's newest event says where its head is.
    let head = if token.is_none() {
        page.first().and_then(|(event, _)| head_of(room_id, event))
    } else {
        None
    };
    // A homeserver that hands out the same page again will not move past
    // it: as a token it refuses.
    let live_since = matches!(
        job,
        Job::Gap {
            live_only: true,
            ..
        }
    )
    .then(|| active.search.cutoff());
    // Told to the media pre-fetch once the page is written.
    #[cfg(not(target_family = "wasm"))]
    let left_out = left_out_of(active, job, &page);
    let walked = walk(job, page, response.end, live_since).map_err(|message| FetchFailure {
        refused: true,
        ..FetchFailure::from(message)
    })?;
    let progress = match job {
        Job::Back { .. } => Progress::Back {
            room_id: room_id.clone(),
            token: walked.token,
            done: walked.done,
            epoch,
            from: token.clone(),
        },
        Job::Gap { id, .. } => Progress::Gap {
            id: *id,
            token: walked.token,
            done: walked.done,
            epoch,
        },
    };
    let changes = walked.changes;
    active
        .search
        .apply(
            changes,
            head.into_iter().collect(),
            Some(progress),
            Vec::new(),
            seen,
            None,
        )
        .await
        .then_some(())
        .ok_or_else(|| "the page could not be written to the index".to_owned())?;
    #[cfg(not(target_family = "wasm"))]
    if !left_out.is_empty() {
        let _ = active.left_out.send(super::prefetch::LeftOut {
            room_id: room.room_id().to_owned(),
            events: left_out,
        });
    }
    #[cfg(test)]
    active.search.fetch_step("written").await;
    Ok(())
}

/// The events of `page`, newest first, that a sync left out, for the media
/// pre-fetch, which hears only syncs. A stretch that goes back to no event
/// known here is of a room just seen: its history, not what a sync left out.
#[cfg(not(target_family = "wasm"))]
fn left_out_of(
    active: &Active,
    job: &Job,
    page: &[(Value, Option<Change>)],
) -> Vec<Raw<AnySyncTimelineEvent>> {
    let Job::Gap { stop_event, .. } = job else {
        return Vec::new();
    };
    if stop_event.is_empty() || active.left_out.receiver_count() == 0 {
        return Vec::new();
    }
    page.iter()
        .take_while(|(event, _)| {
            event.get("event_id").and_then(Value::as_str) != Some(stop_event.as_str())
        })
        .filter_map(|(event, _)| Some(Raw::from_json(serde_json::value::to_raw_value(event).ok()?)))
        .collect()
}

/// What a page of history does for its job.
#[derive(Debug, PartialEq)]
struct Walked {
    changes: Vec<Change>,
    /// Where the next page starts; `None` when `done`.
    token: Option<String>,
    done: bool,
}

/// Takes a page of a job's history, which goes on at `end`. The history
/// ends only where the homeserver gives no `end`: a page can be empty with
/// more behind it. A stretch to fill ends at the event it was to reach,
/// never by time: the times of a room's events need not follow its order.
/// With `live_since` (a room not picked, `Job::Gap::live_only`) what was
/// sent before it is left out as in the live feed, and the stretch ends with
/// the page that reaches that far back.
fn walk(
    job: &Job,
    page: Vec<(Value, Option<Change>)>,
    end: Option<String>,
    live_since: Option<u64>,
) -> std::result::Result<Walked, String> {
    let (token, stop_event) = match job {
        Job::Back { token, .. } => (token, None),
        Job::Gap {
            token, stop_event, ..
        } => (token, Some(stop_event.as_str())),
    };
    if end.is_some() && end == *token {
        return Err("The homeserver gave the same page of history again.".to_owned());
    }
    let mut changes = Vec::new();
    let mut reached = false;
    let mut past = false;
    for (event, change) in page {
        if stop_event.is_some() && event.get("event_id").and_then(Value::as_str) == stop_event {
            reached = true;
            break;
        }
        if let Some(cutoff) = live_since {
            let ts = event.get("origin_server_ts").and_then(Value::as_u64);
            if is_history(ts, cutoff) {
                past = true;
            }
            changes.extend(change.filter(|change| taken_live(change, ts, false, cutoff)));
        } else {
            changes.extend(change);
        }
    }
    let done = reached || past || end.is_none();
    Ok(Walked {
        changes,
        token: if done { None } else { end },
        done,
    })
}

/// Fetches the history of the picked rooms, a page at a time, taking turns.
async fn history(active: Arc<Active>) {
    let search = &active.search;
    let mut enabled = search.enabled.subscribe();
    let mut settled = search.settled.subscribe();
    let mut failures: HashMap<String, u32> = HashMap::new();
    // The soonest retry this fetcher set: idle, it wakes for it rather than
    // after a minute.
    let mut soonest: Option<u64> = None;
    // When the last page of a long read was asked for (`LONG_PAUSE`).
    let mut last_long: Option<u64> = None;
    let server = active.client.homeserver().to_string();
    loop {
        if !(*enabled.borrow_and_update() && *settled.borrow_and_update()) {
            tokio::select! {
                changed = enabled.changed() => if changed.is_err() { return },
                changed = settled.changed() => if changed.is_err() { return },
            }
            continue;
        }
        if let Some(left) = held(&server, now_ms()) {
            sleep(left).await;
            continue;
        }
        // One page asked of the homeserver at a time, by every account and
        // every fetch of this process, at its pace (`pace`). The job is
        // chosen once the turn is there, so that it is the latest; a turn
        // that asks nothing changes nothing.
        let mut turn = pace::Turn::take(&server).await;
        if !(*enabled.borrow() && *settled.borrow()) || held(&server, now_ms()).is_some() {
            continue;
        }
        let now = now_ms();
        let job = match search.run(Op::NextJob { now }).await {
            Ok(Reply::Job(job)) => job,
            // The index cannot be used: nothing to fetch for.
            _ => None,
        };
        // A long read waits out its own pace; anything else that comes
        // meanwhile goes first.
        if let Some(job) = &job
            && job.is_long()
            && let Some(at) = last_long
        {
            let left =
                LONG_PAUSE.saturating_sub(Duration::from_millis(now_ms().saturating_sub(at)));
            if !left.is_zero() {
                drop(turn);
                tokio::select! {
                    _ = search.wake.notified() => {}
                    _ = sleep(left) => {}
                }
                continue;
            }
        }
        if job.as_ref().is_some_and(Job::is_long) {
            last_long = Some(now_ms());
        }
        let Some(job) = job else {
            drop(turn);
            let idle = match soonest.take() {
                Some(at) if at > now => {
                    soonest = Some(at);
                    Duration::from_millis(at - now).min(IDLE)
                }
                _ => IDLE,
            };
            tokio::select! {
                _ = search.wake.notified() => {}
                _ = sleep(idle) => {}
            }
            continue;
        };
        let room_id = match &job {
            Job::Back { room_id, .. } | Job::Gap { room_id, .. } => room_id.clone(),
        };
        let fetched = fetch_in(&active, &job, &mut turn).await;
        drop(turn);
        hold_after(&server, now_ms(), fetched.as_ref().err());
        match fetched {
            Ok(()) => {
                failures.remove(&room_id);
            }
            Err(FetchFailure {
                message,
                wait_ms,
                refused,
                ..
            }) => {
                let count = failures.entry(room_id.clone()).or_default();
                *count += 1;
                let count = *count;
                tracing::info!(%room_id, error = %message, "could not fetch a page of history to index");
                let at = if refused {
                    refused_retry_at(now_ms(), count, wait_ms)
                } else {
                    retry_at(now_ms(), count, wait_ms)
                };
                soonest = Some(soonest.map_or(at, |soonest| soonest.min(at)));
                let recorded = search
                    .change(Op::JobFailed {
                        room_id,
                        error: message,
                        retry_at: at,
                        refused,
                        gap: match &job {
                            Job::Gap { id, .. } => Some(*id),
                            Job::Back { .. } => None,
                        },
                    })
                    .await;
                if recorded.is_err() {
                    // The index takes no writes, as when the disk is full,
                    // and would hand out the same job at once: the fetcher
                    // waits out the back-off itself rather than ask the
                    // homeserver again and again.
                    sleep(Duration::from_millis(retry_at(0, count, wait_ms))).await;
                }
            }
        }
    }
}

/// Reads again the events that waited for their keys.
/// Reads sealed events that were read from the index under the cut
/// `seen`.
async fn unseal(active: &Active, sealed: Vec<Sealed>, seen: u64) {
    if sealed.is_empty() {
        return;
    }
    let mut changes = Vec::new();
    let mut still = Vec::new();
    let cutoff = active.search.cutoff();
    for event in sealed {
        // What was sent before this device existed goes in only for a
        // picked room, however late it can be read.
        if !active.search.is_picked(&event.room_id) && is_history(Some(event.ts), cutoff) {
            changes.push(Change::Unsealed {
                room_id: event.room_id,
                event_id: event.event_id,
            });
            continue;
        }
        let Some(room) = active.client.get_room(&update_room_id(&event.room_id)) else {
            changes.push(Change::Unsealed {
                room_id: event.room_id,
                event_id: event.event_id,
            });
            continue;
        };
        let Ok(raw) = Raw::<AnySyncTimelineEvent>::from_json_string(event.raw.clone()) else {
            changes.push(Change::Unsealed {
                room_id: event.room_id,
                event_id: event.event_id,
            });
            continue;
        };
        let read = match room.decrypt_event(raw.cast_ref_unchecked(), None).await {
            Ok(read) => raw_value(read.raw()).filter(|read| !is_sealed(read)),
            Err(_) => None,
        };
        match read {
            Some(read) => match change_of(&event.room_id, &read, &active.user_id) {
                Some(change) => changes.push(change),
                None => changes.push(Change::Unsealed {
                    room_id: event.room_id,
                    event_id: event.event_id,
                }),
            },
            None => still.push(SealedRef {
                room_id: event.room_id,
                event_id: event.event_id,
            }),
        }
    }
    active
        .search
        .apply(changes, Vec::new(), None, Vec::new(), seen, None)
        .await;
    // Sealed events that could not be written stay sealed, and are read
    // again with the next try.
    if !still.is_empty() {
        let _ = active
            .search
            .change(Op::SealedTried {
                events: still,
                at: now_ms(),
            })
            .await;
    }
}

/// Reads sealed events again when keys arrive, and now and then whatever
/// still waits, which asks the backup for its keys.
async fn keys(active: Arc<Active>) {
    let search = &active.search;
    let Some(received) = active.client.encryption().room_keys_received_stream().await else {
        return;
    };
    futures_util::pin_mut!(received);
    loop {
        let sessions = tokio::select! {
            batch = received.next() => match batch {
                Some(Ok(keys)) => {
                    let sessions: Vec<String> = keys.into_iter().map(|key| key.session_id).collect();
                    search.keys_arrived(&sessions);
                    Some(sessions)
                }
                // Some were missed: everything waiting is tried.
                Some(Err(_)) => None,
                None => return,
            },
            // Sealed events written after their keys came.
            () = search.unseal_now.notified() => {
                Some(search.unseal_sessions.lock().unwrap().drain().collect())
            }
            _ = sleep(RETRY_SEALED_EVERY) => None,
        };
        if !search.indexing() {
            continue;
        }
        match sessions {
            // A page at a time: a key can open many events.
            Some(sessions) => {
                let mut after = None;
                loop {
                    let op = Op::SealedOf {
                        session_ids: sessions.clone(),
                        after: after.clone(),
                        limit: SEALED_PAGE,
                    };
                    let seen = search.seen();
                    let Ok(Reply::Sealed(page)) = search.run(op).await else {
                        break;
                    };
                    let more = page.len() == SEALED_PAGE as usize;
                    after = page.last().map(|sealed| sealed.event_id.clone());
                    unseal(&active, page, seen).await;
                    if !more {
                        break;
                    }
                }
            }
            None => {
                let op = Op::SealedToRetry {
                    limit: RETRY_SEALED,
                };
                let seen = search.seen();
                if let Ok(Reply::Sealed(sealed)) = search.run(op).await {
                    unseal(&active, sealed, seen).await;
                }
            }
        }
    }
}

/// When this device came to be, as the crypto store recorded it, in
/// milliseconds since the epoch.
async fn device_creation(client: &matrix_sdk::Client) -> Option<u64> {
    let device = client.encryption().get_own_device().await.ok()??;
    Some(device.first_time_seen_ts().get().into())
}

/// Whether an event sent at `ts` was sent before `cutoff`: a new device's
/// first sync hands over each room's newest events, which are the room's
/// history, not news. One without a time is taken as new.
fn is_history(ts: Option<u64>, cutoff: u64) -> bool {
    ts.is_some_and(|ts| ts < cutoff)
}

/// Whether the live feed takes `change`, sent at `ts`: the history of a room
/// goes in only when it is picked, and whatever removes a message always.
fn taken_live(change: &Change, ts: Option<u64>, picked: bool, cutoff: u64) -> bool {
    picked || matches!(change, Change::Redaction { .. }) || !is_history(ts, cutoff)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn busy<T>() -> std::result::Result<T, IndexError> {
        Err(IndexError::Unavailable(IndexUnavailable::Busy))
    }

    /// A card's read asks a busy index again and gets its answer once it
    /// caught up.
    #[tokio::test]
    async fn a_moment_of_a_busy_index_still_gets_the_answer() {
        let tries = std::cell::Cell::new(0);
        let deadline = Instant::now() + INDEX_PATIENCE;
        let answer = patiently(Some(deadline), || {
            tries.set(tries.get() + 1);
            let n = tries.get();
            async move { if n < 3 { busy() } else { Ok(7) } }
        })
        .await;
        assert!(matches!(answer, Ok(7)));
        assert_eq!(tries.get(), 3);
    }

    /// An index that stays busy is answered busy at the deadline, also
    /// when a try made again does not answer at all.
    #[tokio::test]
    async fn a_busy_index_is_waited_for_no_longer_than_the_deadline() {
        let started = Instant::now();
        let answer: std::result::Result<u32, _> =
            patiently(Some(started + Duration::from_millis(400)), || async {
                busy()
            })
            .await;
        assert!(matches!(
            answer,
            Err(IndexError::Unavailable(IndexUnavailable::Busy))
        ));
        let waited = started.elapsed();
        assert!(waited >= Duration::from_millis(350), "{waited:?}");
        assert!(waited < Duration::from_millis(1500), "{waited:?}");

        let tries = std::cell::Cell::new(0);
        let started = Instant::now();
        let answer: std::result::Result<u32, _> =
            patiently(Some(started + Duration::from_millis(400)), || {
                tries.set(tries.get() + 1);
                let first = tries.get() == 1;
                async move {
                    if first {
                        busy()
                    } else {
                        std::future::pending().await
                    }
                }
            })
            .await;
        assert!(matches!(
            answer,
            Err(IndexError::Unavailable(IndexUnavailable::Busy))
        ));
        assert!(started.elapsed() < Duration::from_millis(1500));
    }

    /// Only busy is asked again, and nothing is without a deadline.
    #[tokio::test]
    async fn only_a_busy_index_with_a_deadline_is_asked_again() {
        let tries = std::cell::Cell::new(0);
        let answer: std::result::Result<u32, _> = patiently(None, || {
            tries.set(tries.get() + 1);
            async { busy() }
        })
        .await;
        assert!(answer.is_err());
        assert_eq!(tries.get(), 1);
        let answer: std::result::Result<u32, _> =
            patiently(Some(Instant::now() + INDEX_PATIENCE), || {
                tries.set(tries.get() + 1);
                async { Err(IndexError::Failed("broken".to_owned())) }
            })
            .await;
        assert!(matches!(answer, Err(IndexError::Failed(_))));
        assert_eq!(tries.get(), 2);
    }

    #[test]
    fn what_was_sent_before_the_device_existed_is_history() {
        assert!(is_history(Some(999), 1000));
        assert!(!is_history(Some(1000), 1000));
        assert!(!is_history(Some(1001), 1000));
        assert!(!is_history(None, 1000));
    }

    #[test]
    fn the_history_of_a_room_not_picked_stays_out_whatever_it_is() {
        use serde_json::json;
        let me = OwnedUserId::try_from("@me:x").unwrap();
        let read = |event: Value| change_of("!r:x", &event, &me).expect("a change");
        let message = read(json!({
            "type": "m.room.message", "event_id": "$m", "sender": "@a:x",
            "origin_server_ts": 500, "content": { "msgtype": "m.text", "body": "old" }
        }));
        let edit = read(json!({
            "type": "m.room.message", "event_id": "$e", "sender": "@a:x",
            "origin_server_ts": 500, "content": {
                "msgtype": "m.text", "body": "* old, edited",
                "m.new_content": { "msgtype": "m.text", "body": "old, edited" },
                "m.relates_to": { "rel_type": "m.replace", "event_id": "$m" }
            }
        }));
        let reaction = read(json!({
            "type": "m.reaction", "event_id": "$re", "sender": "@a:x",
            "origin_server_ts": 500, "content": {
                "m.relates_to": { "rel_type": "m.annotation", "event_id": "$m", "key": "👍" }
            }
        }));
        assert!(matches!(edit, Change::Edit(_)), "{edit:?}");
        assert!(matches!(reaction, Change::Reaction(_)), "{reaction:?}");
        let redaction = Change::Redaction {
            room_id: "!r:x".to_owned(),
            event_id: "$m".to_owned(),
        };
        let (before, after) = (Some(500), Some(1500));
        for change in [message, edit, reaction] {
            assert!(!taken_live(&change, before, false, 1000), "{change:?}");
            assert!(taken_live(&change, after, false, 1000), "{change:?}");
            assert!(taken_live(&change, before, true, 1000), "{change:?}");
        }
        assert!(taken_live(&redaction, before, false, 1000));
    }

    fn page(events: &[(&str, u64)]) -> Vec<(Value, Option<Change>)> {
        events
            .iter()
            .map(|(id, ts)| {
                let event = serde_json::json!({ "event_id": id, "origin_server_ts": ts });
                let change = Change::Unsealed {
                    room_id: "!r:example.org".to_owned(),
                    event_id: (*id).to_owned(),
                };
                (event, Some(change))
            })
            .collect()
    }

    fn ids(walked: &Walked) -> Vec<&str> {
        walked
            .changes
            .iter()
            .map(|change| match change {
                Change::Unsealed { event_id, .. } => event_id.as_str(),
                _ => unreachable!(),
            })
            .collect()
    }

    /// Only the events an endpoint returns tell of a deletion: an object
    /// a sender put in a message's content or a state event's, shaped like
    /// a redaction or a redacted copy, names nothing deleted.
    #[test]
    fn an_answer_tells_of_deletions_only_in_its_events() {
        use matrix_sdk::ruma::room_version_rules::RoomVersionRules;
        use serde_json::json;
        let rules = RoomVersionRules::V11.redaction;
        let planted = json!({
            "type": "m.room.redaction", "event_id": "$fake", "sender": "@a:x",
            "origin_server_ts": 1, "redacts": "$victim", "content": { "redacts": "$victim" },
        });
        let copied = json!({
            "type": "m.room.message", "event_id": "$victim", "sender": "@a:x",
            "origin_server_ts": 1, "content": {},
            "unsigned": { "redacted_because": { "type": "m.room.redaction" } },
        });
        let carrier = |id: &str| {
            json!({
                "type": "m.room.message", "event_id": id, "sender": "@b:x",
                "origin_server_ts": 2,
                "content": { "msgtype": "m.text", "body": "see", "org.example.quote": planted,
                    "nested": { "list": [copied] } },
            })
        };
        let state = json!({
            "type": "org.example.widget", "event_id": "$s", "state_key": "", "sender": "@b:x",
            "origin_server_ts": 2, "content": { "copy": planted },
        });
        let room = "/_matrix/client/v3/rooms/!r:x";
        for (request, answer) in [
            (
                format!("{room}/messages?dir=b"),
                json!({ "chunk": [carrier("$c1")], "state": [state], "end": "t" }),
            ),
            (
                format!("{room}/context/$c2"),
                json!({ "event": carrier("$c2"), "events_before": [carrier("$c3")],
                "events_after": [], "state": [state] }),
            ),
            (format!("{room}/event/$c4"), carrier("$c4")),
            (format!("{room}/state"), json!([state])),
            (
                format!("{room}/hierarchy"),
                json!({ "custom": [planted, copied], "rooms": [{ "children_state": [planted] }] }),
            ),
            // A state event's content alone, whatever it is shaped like.
            (
                format!("{room}/state/org.example.widget/"),
                json!({ "event": planted, "chunk": [copied] }),
            ),
            (format!("{room}/state/org.example.widget/"), planted.clone()),
            (
                format!("{room}/account_data/org.example"),
                json!({ "chunk": [planted] }),
            ),
        ] {
            assert!(
                answer_targets(&request, &answer, &rules).is_empty(),
                "{request}: {answer}"
            );
        }

        // What the endpoint returns as events does.
        let real = json!({
            "chunk": [planted, copied, json!({
                "type": "m.room.message", "event_id": "$orig", "sender": "@a:x",
                "origin_server_ts": 1, "content": { "body": "hi" },
                "unsigned": { "m.relations": { "m.replace": {
                    "type": "m.room.message", "event_id": "$edit", "sender": "@a:x",
                    "origin_server_ts": 2, "content": {},
                    "unsigned": { "redacted_because": {} },
                } } },
            })],
        });
        let ids: Vec<String> = answer_targets(&format!("{room}/messages"), &real, &rules)
            .into_iter()
            .map(|id| id.to_string())
            .collect();
        assert_eq!(ids, ["$edit", "$victim"]);
        // A state event asked for whole is one.
        let ids: Vec<String> = answer_targets(
            &format!("{room}/state/m.room.message/x?format=event"),
            &copied,
            &rules,
        )
        .into_iter()
        .map(|id| id.to_string())
        .collect();
        assert_eq!(ids, ["$victim"]);
    }

    #[test]
    fn history_ends_only_where_the_homeserver_says() {
        let back = |token: Option<&str>| Job::Back {
            room_id: "!r:x".to_owned(),
            token: token.map(str::to_owned),
            epoch: 1,
        };
        // An empty page with more behind it is not the end.
        let walked = walk(&back(Some("t1")), Vec::new(), Some("t2".to_owned()), None).unwrap();
        assert_eq!((walked.done, walked.token.as_deref()), (false, Some("t2")));
        let walked = walk(&back(Some("t2")), page(&[("$a", 1)]), None, None).unwrap();
        assert_eq!((walked.done, walked.token), (true, None));
        // The same place again is a failure, retried later, not the end.
        assert!(walk(&back(Some("t2")), Vec::new(), Some("t2".to_owned()), None).is_err());
    }

    #[test]
    fn a_stretch_to_fill_ends_at_its_event_whatever_the_times() {
        let gap = Job::Gap {
            id: 1,
            room_id: "!r:x".to_owned(),
            token: None,
            stop_event: "$head".to_owned(),
            stop_ts: 10_000_000,
            epoch: 1,
            live_only: false,
        };
        // Times out of order, far before the head's: the walk goes on.
        let walked = walk(
            &gap,
            page(&[("$new", 10_000_100), ("$federated", 5)]),
            Some("t1".to_owned()),
            None,
        )
        .unwrap();
        assert_eq!(ids(&walked), ["$new", "$federated"]);
        assert_eq!((walked.done, walked.token.as_deref()), (false, Some("t1")));
        let walked = walk(
            &gap,
            page(&[("$late", 7), ("$head", 10_000_000), ("$old", 1)]),
            Some("t2".to_owned()),
            None,
        )
        .unwrap();
        assert_eq!(ids(&walked), ["$late"]);
        assert_eq!((walked.done, walked.token), (true, None));
    }

    #[test]
    fn a_room_not_picked_is_read_back_to_when_the_device_was_made() {
        let gap = Job::Gap {
            id: 1,
            room_id: "!r:x".to_owned(),
            token: None,
            stop_event: String::new(),
            stop_ts: 0,
            epoch: 1,
            live_only: true,
        };
        // All sent since: the walk goes on.
        let walked = walk(
            &gap,
            page(&[("$c", 3_000), ("$b", 2_000)]),
            Some("t1".to_owned()),
            Some(1_000),
        )
        .unwrap();
        assert_eq!(ids(&walked), ["$c", "$b"]);
        assert_eq!((walked.done, walked.token.as_deref()), (false, Some("t1")));
        // What was sent before stays out, and the stretch ends there.
        let walked = walk(
            &gap,
            page(&[("$a", 1_500), ("$old", 999)]),
            Some("t2".to_owned()),
            Some(1_000),
        )
        .unwrap();
        assert_eq!(ids(&walked), ["$a"]);
        assert_eq!((walked.done, walked.token), (true, None));
    }

    #[tokio::test]
    async fn the_feed_keeps_what_the_sync_brings_while_the_index_is_busy() {
        use std::sync::atomic::Ordering;
        // The SDK keeps a few syncs for a reader that falls behind.
        let (sync, updates) = broadcast::channel(4);
        let feed = Feed::default();
        let syncs = async {
            for _ in 0..50 {
                sync.send(Arc::new(RoomUpdates::default())).unwrap();
                tokio::task::yield_now().await;
            }
            drop(sync);
        };
        // Nothing takes from the feed meanwhile, as when the index is busy.
        let me = matrix_sdk::ruma::owned_user_id!("@me:example.org");
        let search = SearchIndex::with_transport(Transport::None, None);
        futures_util::join!(
            drain(&feed, updates, &search, &me, || (0, Choice::Unknown)),
            syncs
        );
        assert_eq!(feed.queue.lock().unwrap().len(), 50);
        assert!(!feed.lost.load(Ordering::Relaxed));
        assert!(feed.closed.load(Ordering::Relaxed));
    }

    #[cfg(unix)]
    #[test]
    fn the_index_is_the_users_alone() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("dirac-private-index-{}", std::process::id()));
        let path = dir.join("slot").join(FILE);
        private_index(&path).unwrap();
        let mut index = dirac_index::Index::open(&path, dirac_index::Journal::Wal).unwrap();
        index.handle(Op::SetEnabled(true)).unwrap();
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(path.parent().unwrap()), 0o700);
        assert_eq!(mode(&path), 0o600);
        let mut wal = path.as_os_str().to_owned();
        wal.push("-wal");
        assert_eq!(mode(std::path::Path::new(&wal)), 0o600);
        drop(index);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_index_another_account_left_is_deleted_unread() {
        let dir = std::env::temp_dir().join(format!("dirac-owned-index-{}", std::process::id()));
        let path = dir.join("slot").join(FILE);
        let owner = "@owner:test DEVICEA";
        let mut index = open_owned(&path, owner).unwrap();
        index.handle(Op::SetEnabled(false)).unwrap();
        index
            .handle(Op::Pick {
                room_id: "!r:test".to_owned(),
                picked: true,
            })
            .unwrap();
        drop(index);
        let state = |index: &mut dirac_index::Index| match index.handle(Op::State).unwrap() {
            Reply::State(state) => state,
            other => panic!("{other:?}"),
        };
        // The same account opening it again, as after a restart, keeps it.
        let again = open_owned(&path, owner).unwrap();
        assert!(again.settled().unwrap());
        drop(again);
        // A login of another account, or a new login of the same user, on
        // the slot finds nothing of it: not its rooms, nor its choice.
        let mut other = open_owned(&path, "@owner:test DEVICEB").unwrap();
        let found = state(&mut other);
        assert!(found.rooms.is_empty(), "{found:?}");
        assert!(!other.settled().unwrap());
        drop(other);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn queued_syncs_are_written_together_until_one_leaves_a_room() {
        use matrix_sdk::{
            deserialized_responses::TimelineEvent,
            ruma::owned_room_id,
            sync::{JoinedRoomUpdate, LeftRoomUpdate},
        };
        let sync = |events: usize, left: bool, seen: u64| {
            let mut joined = JoinedRoomUpdate::default();
            joined.timeline.events = (0..events)
                .map(|i| {
                    let event = serde_json::json!({
                        "type": "m.room.message", "event_id": format!("${i}"),
                        "sender": "@a:example.org", "origin_server_ts": 1,
                        "content": { "msgtype": "m.text", "body": "said" },
                    });
                    TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
                })
                .collect();
            let mut updates = RoomUpdates::default();
            updates
                .joined
                .insert(owned_room_id!("!in:example.org"), joined);
            if left {
                updates.left.insert(
                    owned_room_id!("!out:example.org"),
                    LeftRoomUpdate::default(),
                );
            }
            Received {
                updates: Arc::new(updates),
                left: Vec::new(),
                seen,
                choice: Choice::Known(1),
                overflow: false,
            }
        };
        let sizes = |queue: &mut VecDeque<Received>| -> Vec<usize> {
            let mut sizes = Vec::new();
            loop {
                let batch = take_batch(queue);
                if batch.is_empty() {
                    return sizes;
                }
                sizes.push(batch.len());
            }
        };
        let mut queue = VecDeque::from([
            sync(1, false, 0),
            sync(1, false, 0),
            sync(1, false, 0),
            // A departure goes alone: what came before it is written
            // before it, and what comes after, after it.
            sync(1, true, 0),
            sync(1, false, 0),
            // Another cut.
            sync(1, false, 1),
        ]);
        assert_eq!(sizes(&mut queue), [3, 1, 1, 1]);
        // At most so many syncs, and so many events, in one write.
        let mut queue: VecDeque<_> = (0..BATCH_SYNCS + 1).map(|_| sync(0, false, 0)).collect();
        assert_eq!(sizes(&mut queue), [BATCH_SYNCS, 1]);
        let mut queue = VecDeque::from([
            sync(600, false, 0),
            sync(400, false, 0),
            sync(1, false, 0),
            sync(2000, false, 0),
        ]);
        assert_eq!(sizes(&mut queue), [2, 1, 1]);
    }

    /// The sync is read from the start, while the index opens: the
    /// broadcast, which keeps only a few syncs for a slow reader, lets go
    /// of nothing.
    #[tokio::test]
    async fn what_the_sync_brings_while_the_index_opens_is_kept() {
        use matrix_sdk::ruma::owned_user_id;
        use std::sync::atomic::Ordering;
        let me = owned_user_id!("@me:example.org");
        let (sender, updates) = broadcast::channel(2);
        let feed = Feed::default();
        let (opened, opening) = oneshot::channel::<()>();
        let syncs = async {
            for _ in 0..10 {
                sender.send(Arc::new(RoomUpdates::default())).unwrap();
                tokio::task::yield_now().await;
            }
            opened.send(()).unwrap();
            drop(sender);
        };
        let search = SearchIndex::with_transport(Transport::None, None);
        let taken = feeding(
            &feed,
            updates,
            &search,
            &me,
            || (0, Choice::Unknown),
            async {
                opening.await.unwrap();
                feed.queue.lock().unwrap().len()
            },
        );
        let ((), taken) = futures_util::join!(syncs, taken);
        assert_eq!(taken, 10);
        assert!(!feed.lost.load(Ordering::Relaxed));
    }

    /// A client of `@me` whose state store is in `dir`, as after a restart.
    #[cfg(not(target_family = "wasm"))]
    pub(super) async fn stored_client(dir: &std::path::Path) -> matrix_sdk::Client {
        use matrix_sdk::{
            SessionMeta, SessionTokens,
            authentication::matrix::MatrixSession,
            ruma::{owned_device_id, owned_user_id},
        };
        let client = matrix_sdk::Client::builder()
            .homeserver_url("http://127.0.0.1:9")
            .sqlite_store(dir, None)
            .build()
            .await
            .unwrap();
        client
            .restore_session(MatrixSession {
                meta: SessionMeta {
                    user_id: owned_user_id!("@me:example.org"),
                    device_id: owned_device_id!("DEVICE"),
                },
                tokens: SessionTokens {
                    access_token: "token".to_owned(),
                    refresh_token: None,
                },
            })
            .await
            .unwrap();
        client
    }

    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn a_native_login_does_not_open_an_earlier_logins_index() {
        use dirac_index::model::{Body, Message, MessageKind};
        let dir = std::env::temp_dir().join(format!("dirac-fresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let host: Arc<dyn Host> = Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        // A former login of the same user and device ID left an index.
        let owner = "@me:example.org DEVICE".to_owned();
        let room = "!r:example.org";
        let path =
            std::path::PathBuf::from(host.store_location("slot", crate::host::Stores::Legacy))
                .join(FILE);
        {
            let mut index = open_owned(&path, &owner).unwrap();
            index.handle(Op::SetEnabled(true)).unwrap();
            let message = Message {
                event_id: "$old".to_owned(),
                room_id: room.to_owned(),
                sender: "@other:example.org".to_owned(),
                ts: 1,
                event_type: "m.room.message".to_owned(),
                kind: MessageKind::Message,
                thread_root: None,
                reply_to: None,
                body: Body {
                    content: serde_json::json!({ "msgtype": "m.text", "body": "former" }),
                    text: "former".to_owned(),
                    msgtype: Some("m.text".to_owned()),
                    ..Body::default()
                },
            };
            index.apply(&[Change::Message(message)], &[], None).unwrap();
        }
        let found = |search: Arc<SearchIndex>| async move {
            let filter = SearchFilter {
                rooms: vec![room.to_owned()],
                terms: "former".to_owned(),
                ..SearchFilter::default()
            };
            match search.run(Op::Count(filter)).await {
                Ok(Reply::Count(count)) => count,
                other => panic!("{other:?}"),
            }
        };
        // Without the record, the same owner reads what it finds.
        let search = SearchIndex::open(
            &host,
            &host.store_location("slot", crate::host::Stores::Legacy),
            owner.clone(),
            false,
            None,
        );
        assert_eq!(found(search.clone()).await, 1);
        search.close().await;
        // The new login has its own stores, also when first opened on a
        // restart with the same user and device ID.
        let search = SearchIndex::open(
            &host,
            &host.store_location("slot", crate::host::Stores::Login("new")),
            owner,
            false,
            None,
        );
        assert_eq!(found(search.clone()).await, 0);
        search.close().await;
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A message of `room`, for the tests below.
    #[cfg(not(target_family = "wasm"))]
    fn said_at(id: &str, room: &str, text: &str, ts: u64) -> Change {
        match said(id, room, text) {
            Change::Message(message) => {
                Change::Message(dirac_index::model::Message { ts, ..message })
            }
            other => other,
        }
    }

    fn said(id: &str, room: &str, text: &str) -> Change {
        use dirac_index::model::{Body, Message, MessageKind};
        Change::Message(Message {
            event_id: id.to_owned(),
            room_id: room.to_owned(),
            sender: "@other:example.org".to_owned(),
            ts: 1,
            event_type: "m.room.message".to_owned(),
            kind: MessageKind::Message,
            thread_root: None,
            reply_to: None,
            body: Body {
                content: serde_json::json!({ "msgtype": "m.text", "body": text }),
                text: text.to_owned(),
                msgtype: Some("m.text".to_owned()),
                ..Body::default()
            },
        })
    }

    #[cfg(not(target_family = "wasm"))]
    async fn count_of(search: &SearchIndex, rooms: &[&str], terms: &str) -> u64 {
        let filter = SearchFilter {
            rooms: rooms.iter().map(|r| (*r).to_owned()).collect(),
            terms: terms.to_owned(),
            ..SearchFilter::default()
        };
        match search.run(Op::Count(filter)).await {
            Ok(Reply::Count(count)) => count,
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_rate_limited_page_is_asked_for_once_and_waits_as_told() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use matrix_sdk::{
            SessionMeta, SessionTokens,
            authentication::matrix::MatrixSession,
            ruma::{owned_device_id, owned_user_id, room_id},
        };
        use serde_json::json;

        let asked = Arc::new(AtomicUsize::new(0));
        let counted = asked.clone();
        let homeserver = crate::account::fake::homeserver(move |received| {
            if received.path.ends_with("/messages") {
                counted.fetch_add(1, Ordering::SeqCst);
                return (
                    429,
                    json!({
                        "errcode": "M_LIMIT_EXCEEDED",
                        "error": "Too many requests",
                        "retry_after_ms": 90_000,
                    }),
                );
            }
            crate::account::fake::basics(received)
                .unwrap_or_else(|| (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })))
        })
        .await;
        let client = matrix_sdk::Client::builder()
            .homeserver_url(&homeserver)
            .build()
            .await
            .unwrap();
        client
            .restore_session(MatrixSession {
                meta: SessionMeta {
                    user_id: owned_user_id!("@me:example.org"),
                    device_id: owned_device_id!("DEVICE"),
                },
                tokens: SessionTokens {
                    access_token: "token".to_owned(),
                    refresh_token: None,
                },
            })
            .await
            .unwrap();
        let failure = tokio::time::timeout(
            Duration::from_secs(10),
            page_of(
                &client,
                room_id!("!r:example.org"),
                Some("t1".to_owned()),
                PAGE,
            ),
        )
        .await
        .expect("the limit was not waited out behind the scenes");
        let Err(failure) = failure else {
            panic!("a limit is a failure");
        };
        // One request, no storm of them.
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        assert_eq!(failure.wait_ms, Some(90_000));
        assert!(failure.limited);
        // The room is tried again once the homeserver's wait is over, when
        // that is longer than its back-off; the job starts from the same
        // token then (`a_picked_room_walks_back_then_fills_what_syncs_skip`
        // in the index).
        assert_eq!(retry_at(1_000, 1, failure.wait_ms), 91_000);
        assert_eq!(retry_at(1_000, 1, Some(5_000)), 31_000);
        assert_eq!(retry_at(1_000, 1, None), 31_000);
    }

    /// A homeserver on this device that closes the connection of each of
    /// the first `drops` requests for history `after` a while instead of
    /// answering, and answers the rest with an empty page; the client signed
    /// in there, and how many requests for history came.
    async fn dropping_homeserver(
        drops: usize,
        after: Duration,
    ) -> (matrix_sdk::Client, Arc<std::sync::atomic::AtomicUsize>) {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use matrix_sdk::{
            SessionMeta, SessionTokens,
            authentication::matrix::MatrixSession,
            ruma::{owned_device_id, owned_user_id},
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let asked = Arc::new(AtomicUsize::new(0));
        let counted = asked.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let counted = counted.clone();
                tokio::spawn(async move {
                    let mut buffer = [0u8; 4096];
                    let read = socket.read(&mut buffer).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buffer[..read]);
                    let body = if request.contains("/messages") {
                        if counted.fetch_add(1, Ordering::SeqCst) < drops {
                            // Gone before a byte of the answer.
                            tokio::time::sleep(after).await;
                            return;
                        }
                        r#"{"start":"t1","chunk":[]}"#
                    } else {
                        r#"{"versions":["v1.11"]}"#
                    };
                    let answer = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(answer.as_bytes()).await;
                });
            }
        });
        let client = crate::transport::configure(
            matrix_sdk::Client::builder().homeserver_url(format!("http://{address}")),
            None,
        )
        .unwrap()
        .build()
        .await
        .unwrap();
        client
            .restore_session(MatrixSession {
                meta: SessionMeta {
                    user_id: owned_user_id!("@reader:example.org"),
                    device_id: owned_device_id!("READERDEVICE"),
                },
                tokens: SessionTokens {
                    access_token: "token".to_owned(),
                    refresh_token: None,
                },
            })
            .await
            .unwrap();
        (client, asked)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_page_of_history_is_asked_again_when_the_connection_drops() {
        use std::sync::atomic::Ordering;

        let (client, asked) = dropping_homeserver(1, Duration::ZERO).await;
        let page = tokio::time::timeout(
            Duration::from_secs(20),
            page_of(
                &client,
                matrix_sdk::ruma::room_id!("!history:example.org"),
                None,
                PAGE,
            ),
        )
        .await
        .expect("the page came in time");
        let Ok(page) = page else {
            panic!("no page came on a new connection");
        };
        assert!(page.chunk.is_empty());
        assert_eq!(asked.load(Ordering::SeqCst), 2);
    }

    /// The homeserver may still be at work on a page whose connection dropped
    /// after a while: it is given as long again before it is asked anew.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_page_lost_late_is_asked_again_as_much_later() {
        let ran = Duration::from_millis(600);
        let (client, asked) = dropping_homeserver(1, ran).await;
        let started = Instant::now();
        let hall = matrix_sdk::ruma::room_id!("!history:example.org");
        assert!(page_of(&client, hall, None, PAGE).await.is_ok());
        assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 2);
        let took = started.elapsed();
        assert!(took >= ran * 2, "asked again at once: {took:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_page_whose_connection_keeps_dropping_says_so_in_words() {
        use std::sync::atomic::Ordering;

        let (client, asked) = dropping_homeserver(usize::MAX, Duration::ZERO).await;
        let failure = tokio::time::timeout(
            Duration::from_secs(20),
            page_of(
                &client,
                matrix_sdk::ruma::room_id!("!history:example.org"),
                None,
                PAGE,
            ),
        )
        .await
        .expect("the failure came in time");
        let Err(failure) = failure else {
            panic!("a page came");
        };
        // Asked again once, on a new connection.
        assert_eq!(asked.load(Ordering::SeqCst), 2);
        assert_eq!(failure.message, crate::error::CONNECTION_LOST);
        assert!(!failure.limited && !failure.refused);
    }

    /// The whole history of a room, from a homeserver that answers quickly,
    /// takes few requests: larger pages after the first.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_quick_homeserver_is_asked_for_history_in_few_requests() {
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        const SENT: usize = 1_000;
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                return Some((200, json!({ "room_id": HALL })));
            }
            if received.method != "GET" || !path.ends_with("/messages") {
                return None;
            }
            let asked = |name: &str| {
                let mut parts = received.target.split(['?', '&']);
                parts.find_map(|part| part.strip_prefix(name)?.parse::<usize>().ok())
            };
            let from = asked("from=").unwrap_or(0);
            let until = SENT.min(from + asked("limit=").unwrap_or(10));
            let chunk: Vec<_> = (from..until)
                .map(|n| {
                    let word = if n + 1 == SENT { "zqxoldest" } else { "word" };
                    json!({
                        "type": "m.room.message", "event_id": format!("$m{n}"),
                        "room_id": HALL, "sender": "@other:example.org",
                        "origin_server_ts": 1_000_000 - n,
                        "content": { "msgtype": "m.text", "body": word },
                    })
                })
                .collect();
            let mut page = json!({ "start": from.to_string(), "chunk": chunk });
            if until < SENT {
                page["end"] = json!(until.to_string());
            }
            Some((200, page))
        })
        .await;
        active
            .client
            .join_room_by_id(&matrix_sdk::ruma::RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        active
            .search_pick_room(PickRoomParams {
                room_id: HALL.to_owned(),
                picked: true,
            })
            .await
            .unwrap();
        for _ in 0..1200 {
            if count_of(&active.search, &[HALL], "zqxoldest").await == 1 {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(count_of(&active.search, &[HALL], "zqxoldest").await, 1);
        let asked: Vec<String> = {
            let log = log.lock().unwrap();
            let asked = log.iter().filter(|line| line.contains("/messages"));
            asked.cloned().collect()
        };
        // 100, then 250 at a time; ten of 100 before.
        assert!((4..=6).contains(&asked.len()), "{asked:#?}");

        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_redaction_sent_here_removes_the_message_once_accepted() {
        use std::sync::atomic::{AtomicBool, Ordering};

        use dirac_index::model::{Body, Message, MessageKind};
        use matrix_sdk::ruma::{RoomId, event_id};
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        // The homeserver takes the redaction only when told to.
        let accept = Arc::new(AtomicBool::new(false));
        let accepting = accept.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.method == "PUT" && path.contains("/redact/") {
                Some(if accepting.load(Ordering::SeqCst) {
                    (200, json!({ "event_id": "$redaction" }))
                } else {
                    (500, json!({ "errcode": "M_UNKNOWN", "error": "not yet" }))
                })
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let message = Message {
            event_id: "$said".to_owned(),
            room_id: HALL.to_owned(),
            sender: "@me:example.org".to_owned(),
            ts: now_ms(),
            event_type: "m.room.message".to_owned(),
            kind: MessageKind::Message,
            thread_root: None,
            reply_to: None,
            body: Body {
                text: "a word too many".to_owned(),
                ..Body::default()
            },
        };
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![Change::Message(message)],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None
                )
                .await
        );
        let shown = || async {
            active
                .search_message(MessageParams {
                    room_id: HALL.to_owned(),
                    event_id: "$said".to_owned(),
                    debug_filter: None,
                })
                .await
                .unwrap()
                .hit
                .is_some()
        };
        let in_index = || async {
            matches!(
                active
                    .search
                    .run(Op::Message(MessageParams {
                        room_id: HALL.to_owned(),
                        event_id: "$said".to_owned(),
                        debug_filter: None,
                    }))
                    .await,
                Ok(Reply::Hit(Some(_)))
            )
        };
        assert!(shown().await);

        active.client.send_queue().set_enabled(true).await;
        room.send_queue()
            .redact(event_id!("$said").to_owned(), None)
            .await
            .expect("queued");
        // Not accepted yet: the room is withheld, and the message stays in
        // the index, which takes nothing the homeserver may yet refuse.
        sleep(Duration::from_millis(500)).await;
        assert!(!shown().await);
        assert!(in_index().await);
        accept.store(true, Ordering::SeqCst);
        room.send_queue().set_enabled(true);
        let mut gone = false;
        for _ in 0..200 {
            if !in_index().await {
                gone = true;
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert!(gone, "the message stayed in the index after the redaction");
        // Released once applied, without the message.
        let mut released = false;
        for _ in 0..200 {
            if active.search.targets.pending_rooms().unwrap().is_empty() {
                released = true;
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert!(released);
        assert!(!shown().await);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A look through a room's history for mentions reads its whole page
    /// for what was redacted: a redaction past `until`, the only one on the
    /// page, still takes its message out of search.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_mention_scan_takes_a_redaction_past_its_end() {
        use dirac_index::model::{Body, Message, MessageKind};
        use dirac_protocol::timeline::MentionsParams;
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let event = |id: &str, ts: u64, body: &str| {
            json!({
                "type": "m.room.message", "event_id": id, "room_id": HALL,
                "sender": "@other:example.org", "origin_server_ts": ts,
                "content": { "msgtype": "m.text", "body": body },
            })
        };
        let page = json!({
            "chunk": [
                event("$new", 30, "hello"),
                event("$until", 20, "seen before"),
                {
                    "type": "m.room.redaction", "event_id": "$redaction", "room_id": HALL,
                    "sender": "@other:example.org", "origin_server_ts": 10,
                    "redacts": "$secret", "content": { "redacts": "$secret" },
                },
            ],
            "start": "s1",
            "end": "s2",
        });
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.method == "GET" && path.ends_with("/messages") {
                Some((200, page.clone()))
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let message = Message {
            event_id: "$secret".to_owned(),
            room_id: HALL.to_owned(),
            sender: "@other:example.org".to_owned(),
            ts: 5,
            event_type: "m.room.message".to_owned(),
            kind: MessageKind::Message,
            thread_root: None,
            reply_to: None,
            body: Body {
                text: "a word too many".to_owned(),
                ..Body::default()
            },
        };
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![Change::Message(message)],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None
                )
                .await
        );
        let in_index = || async {
            matches!(
                active
                    .search
                    .run(Op::Message(MessageParams {
                        room_id: HALL.to_owned(),
                        event_id: "$secret".to_owned(),
                        debug_filter: None,
                    }))
                    .await,
                Ok(Reply::Hit(Some(_)))
            )
        };
        assert!(in_index().await);
        let scanned = active
            .mentions(MentionsParams {
                room_id: HALL.to_owned(),
                names: false,
                from: None,
                until: Some("$until".to_owned()),
                limit: 10,
                scan: None,
            })
            .await
            .expect("looked through");
        assert!(scanned.reached);
        assert_eq!(scanned.scanned, 1, "only what is short of `until`");
        let mut gone = false;
        for _ in 0..200 {
            if !in_index().await {
                gone = true;
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert!(
            gone,
            "the message redacted past `until` stayed in the index"
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An account in a room whose history is one message, its index on.
    async fn in_a_quiet_hall() -> (
        crate::account::AccountBackend,
        Arc<Active>,
        std::path::PathBuf,
        dirac_protocol::timeline::MentionsParams,
    ) {
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.method == "GET" && path.ends_with("/messages") {
                Some((
                    200,
                    json!({ "start": "s1", "chunk": [{
                        "type": "m.room.message", "event_id": "$new", "room_id": HALL,
                        "sender": "@other:example.org", "origin_server_ts": 30,
                        "content": { "msgtype": "m.text", "body": "hello" },
                    }] }),
                ))
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let params = dirac_protocol::timeline::MentionsParams {
            room_id: HALL.to_owned(),
            names: false,
            from: None,
            until: None,
            limit: 10,
            scan: None,
        };
        (account, active, dir, params)
    }

    /// A deletion of `event_id` in `room_id`, as an answer that tells of it
    /// writes it down.
    fn deletion(
        room_id: &str,
        event_id: &str,
    ) -> matrix_sdk_base::store::redaction_targets::RedactionTargetsWrite {
        let mut write = matrix_sdk_base::store::redaction_targets::RedactionTargetsWrite::default();
        write
            .events
            .entry(room_id.try_into().unwrap())
            .or_default()
            .insert(event_id.try_into().unwrap());
        write
    }

    /// Recent Mentions stopped (its menu closed, its other tab opened)
    /// while it writes down what a page says was deleted: wherever the
    /// write is dropped, its room is shown again once the index applied the
    /// deletion. It stayed withheld until the app started again, from
    /// search and from every later look for mentions.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_write_of_a_deletion_dropped_halfway_does_not_keep_its_room() {
        let (account, active, dir, params) = in_a_quiet_hall().await;
        let targets = active.client.redaction_targets();
        let mut dropped = 0;
        for steps in 1..=12 {
            let mut writing =
                Box::pin(targets.record(deletion(&params.room_id, &format!("$gone{steps}"))));
            let mut done = false;
            for _ in 0..steps {
                done = futures_util::poll!(writing.as_mut()).is_ready();
                if done {
                    break;
                }
                sleep(Duration::from_millis(3)).await;
            }
            dropped += usize::from(!done);
            drop(writing);
            let released = matrix_sdk::timeout::timeout(
                async {
                    while active
                        .search
                        .targets
                        .pending_rooms()
                        .is_none_or(|pending| pending.contains(&params.room_id))
                    {
                        sleep(Duration::from_millis(5)).await;
                    }
                },
                Duration::from_secs(5),
            )
            .await;
            assert!(released.is_ok(), "withheld for good, dropped at {steps}");
        }
        assert!(dropped > 0, "no write was dropped halfway");
        active.mentions(params).await.expect("looked through");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Recent Mentions is the user's act: it waits for no look at the room's
    /// history the app makes by itself, nor for the pause after one that
    /// failed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_mention_scan_goes_before_the_apps_own_walks() {
        use crate::account::walks::Walk;
        let (account, active, dir, params) = in_a_quiet_hall().await;
        let hall: matrix_sdk::ruma::OwnedRoomId = params.room_id.as_str().try_into().unwrap();
        let own = Walk::of_history(&active.user_id, &hall).await;
        let page = matrix_sdk::timeout::timeout(active.mentions(params), Duration::from_secs(5))
            .await
            .expect("waits for no walk of the app's own")
            .expect("looked through");
        assert_eq!(page.scanned, 1);
        drop(own);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// While the index is busy, or opens again, a deletion waits for it, and
    /// so does Recent Mentions: it gets its page once the index applied the
    /// deletion, which is soon after the index is back, never a failure.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_mention_scan_waits_for_a_busy_index() {
        let (account, active, dir, params) = in_a_quiet_hall().await;
        for why in [IndexUnavailable::Busy, IndexUnavailable::Opening] {
            *active.search.removals_fail.lock().unwrap() = Some(why);
            active
                .client
                .redaction_targets()
                .record(deletion(&params.room_id, &format!("${why:?}")))
                .await
                .unwrap();
            let scan = {
                let (active, params) = (active.clone(), params.clone());
                tokio::spawn(async move { active.mentions(params).await })
            };
            sleep(MENTION_SCAN_WAIT + Duration::from_secs(1)).await;
            assert!(!scan.is_finished(), "answered while the index is {why:?}");
            *active.search.removals_fail.lock().unwrap() = None;
            let page = matrix_sdk::timeout::timeout(scan, Duration::from_secs(10))
                .await
                .expect("the deletion is applied soon after the index is back")
                .unwrap()
                .expect("looked through");
            assert_eq!(page.scanned, 1);
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An index that is broken, not busy, applies nothing: Recent Mentions
    /// says so after a moment instead of waiting without end.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_mention_scan_says_when_the_index_is_broken() {
        let (account, active, dir, params) = in_a_quiet_hall().await;
        *active.search.removals_fail.lock().unwrap() = Some(IndexUnavailable::Failed);
        active
            .client
            .redaction_targets()
            .record(deletion(&params.room_id, "$gone"))
            .await
            .unwrap();
        let answer = matrix_sdk::timeout::timeout(
            active.mentions(params),
            MENTION_SCAN_WAIT + Duration::from_secs(5),
        )
        .await
        .expect("answered");
        assert!(answer.is_err());
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A redaction the SDK sends itself, around the send queue (a
    /// reaction's removal, a send aborted too late): taken, it leaves the
    /// index; refused, it releases its room and leaves the message; one
    /// whose answer said nothing waits until its sync brings it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_redaction_sent_around_the_queue_is_followed_to_its_answer() {
        use matrix_sdk::ruma::{RoomId, event_id};
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.method == "PUT" && path.contains("/redact/") {
                Some(if path.contains("taken") {
                    (200, json!({ "event_id": "$redaction" }))
                } else {
                    (403, json!({ "errcode": "M_FORBIDDEN", "error": "no" }))
                })
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![
                        said("$taken", HALL, "zqxaround"),
                        said("$refused", HALL, "zqxaround"),
                        said("$lost", HALL, "zqxlost"),
                        said("$kept", HALL, "zqxkept"),
                    ],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None,
                )
                .await
        );
        let settled = || async {
            for _ in 0..200 {
                if active.search.targets.pending_rooms().unwrap().is_empty() {
                    return true;
                }
                sleep(Duration::from_millis(25)).await;
            }
            false
        };
        room.redact(event_id!("$taken"), None, None)
            .await
            .expect("taken");
        assert!(settled().await);
        assert_eq!(count_of(&active.search, &[HALL], "zqxaround").await, 1);
        assert!(
            room.redact(event_id!("$refused"), None, None)
                .await
                .is_err()
        );
        assert!(settled().await);
        assert_eq!(count_of(&active.search, &[HALL], "zqxaround").await, 1);

        // No answer that says: withheld until the sync brings it.
        active
            .search_redaction_queued("lost", HALL, "$refused")
            .await
            .unwrap();
        assert!(!active.search.targets.pending_rooms().unwrap().is_empty());
        active
            .search
            .targets
            .record(HALL, &["$refused".to_owned()])
            .await
            .unwrap();
        assert!(settled().await);
        assert_eq!(count_of(&active.search, &[HALL], "zqxaround").await, 0);

        // The same, with the target written by the SDK where its sync is
        // stored, as for every sync: once the index deleted the event, the
        // room is read again at once, not after `UNKNOWN_ANSWER`. The
        // redacted message is never in the results.
        active
            .search_redaction_queued("lost again", HALL, "$lost")
            .await
            .unwrap();
        assert!(
            active
                .search
                .targets
                .pending_rooms()
                .unwrap()
                .contains(HALL)
        );
        let mut write = matrix_sdk_base::store::redaction_targets::RedactionTargetsWrite::default();
        write
            .events
            .entry(RoomId::parse(HALL).unwrap())
            .or_default()
            .insert(event_id!("$lost").to_owned());
        active
            .client
            .redaction_targets()
            .record(write)
            .await
            .unwrap();
        assert!(
            settled().await,
            "the room stayed withheld after its target was applied"
        );
        assert_eq!(count_of(&active.search, &[HALL], "zqxlost").await, 0);
        assert_eq!(count_of(&active.search, &[HALL], "zqxkept").await, 1);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What a read costs through the whole path (the stores told, the
    /// scope and the pending rooms, the query, the check of each hit
    /// against the SDK's event store, the stamp), over 20,000 messages with
    /// edits, reactions and custom emoji, while another room is withheld.
    /// Run by hand: `cargo test -p dirac-core --lib reads_through_the_gate -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "a measurement"]
    async fn reads_through_the_gate_cost() {
        use dirac_index::model::{Body, Edit, Reaction};
        use dirac_protocol::search::SearchOrder;
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        const MESSAGES: usize = 20_000;
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let seen = active.search.seen();
        let mut batch = Vec::new();
        for i in 0..MESSAGES {
            let id = format!("$m{i}");
            batch.push(said(&id, HALL, &format!("common word{} text {i}", i % 50)));
            if i % 3 == 0 {
                let text = format!("common word{} edited {i}", i % 50);
                batch.push(Change::Edit(Edit {
                    event_id: format!("$e{i}"),
                    room_id: HALL.to_owned(),
                    target: id.clone(),
                    sender: "@other:example.org".to_owned(),
                    ts: 2,
                    body: Body {
                        content: json!({ "msgtype": "m.text", "body": text }),
                        text,
                        msgtype: Some("m.text".to_owned()),
                        ..Body::default()
                    },
                }));
            }
            if i % 2 == 0 {
                let custom = i % 10 == 0;
                batch.push(Change::Reaction(Reaction {
                    event_id: format!("$r{i}"),
                    room_id: HALL.to_owned(),
                    target: id.clone(),
                    sender: format!("@reactor{}:example.org", i % 7),
                    ts: 3,
                    key: if custom {
                        "mxc://example.org/party".to_owned()
                    } else {
                        "👍".to_owned()
                    },
                    shortcode: custom.then(|| "partyparrot".to_owned()),
                }));
            }
            if batch.len() >= 2_000 {
                assert!(
                    active
                        .search
                        .apply(
                            std::mem::take(&mut batch),
                            Vec::new(),
                            None,
                            Vec::new(),
                            seen,
                            None
                        )
                        .await
                );
            }
        }
        assert!(
            active
                .search
                .apply(batch, Vec::new(), None, Vec::new(), seen, None)
                .await
        );
        // Another room waits for a redaction: every read leaves it out.
        active
            .search
            .targets
            .record("!elsewhere:example.org", &["$gone".to_owned()])
            .await
            .unwrap();
        let rooms = vec![HALL.to_owned(), "!elsewhere:example.org".to_owned()];
        let filter = SearchFilter {
            rooms: rooms.clone(),
            terms: "common".to_owned(),
            ..SearchFilter::default()
        };
        async fn timed<T, F: std::future::Future<Output = T>>(
            name: &str,
            mut run: impl FnMut() -> F,
        ) {
            let mut took = Vec::new();
            for _ in 0..11 {
                let started = std::time::Instant::now();
                run().await;
                took.push(started.elapsed());
            }
            took.sort();
            eprintln!("{name}: median {:?}, slowest {:?}", took[5], took[10]);
        }
        for order in [SearchOrder::Newest, SearchOrder::Rank] {
            let label = format!("100 hits, {order:?}");
            timed(&label, || {
                let params = SearchParams {
                    filter: filter.clone(),
                    order,
                    limit: 100,
                    cursor: None,
                };
                let active = &active;
                async move {
                    let page = active.search_messages(params).await.unwrap();
                    assert_eq!(page.results.len(), 100);
                }
            })
            .await;
        }
        timed("count", || {
            let active = &active;
            let filter = filter.clone();
            async move {
                assert!(active.search_count(filter).await.unwrap().count as usize >= MESSAGES);
            }
        })
        .await;
        timed("reaction senders", || {
            let active = &active;
            let rooms = rooms.clone();
            async move {
                active
                    .search_suggest(SuggestParams {
                        kind: SuggestKind::ReactionSenders,
                        rooms,
                        query: String::new(),
                        limit: 30,
                    })
                    .await
                    .unwrap();
            }
        })
        .await;
        timed("custom emoji", || {
            let active = &active;
            async move {
                assert!(
                    !active
                        .search_emoji(EmojiParams {
                            rooms: vec![HALL.to_owned()],
                            query: "parrot".to_owned(),
                            limit: 12,
                        })
                        .await
                        .unwrap()
                        .items
                        .is_empty()
                );
            }
        })
        .await;
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A page of history the index fetches itself, with the app stopped at
    /// each of its steps: before it is asked for, while the homeserver
    /// answers, once the answer is in, once it is read (decrypted), when
    /// writing what it says was deleted fails, once that is written, and
    /// after the page was written. The page is the first place this device
    /// learns that a message and an edit it already indexed were deleted.
    /// The next start never deletes the room's index. Where the page's
    /// deletions were not written, the room is held from the first moment:
    /// no search, count or mention card shows anything of it, until the
    /// page was asked for again and its deletions applied; then everything
    /// else of the room is there and the deleted text is not. Also with the
    /// app stopped again while the page is asked for again, and with the
    /// homeserver out of reach at first.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_history_page_stopped_at_any_step_loses_nothing_and_keeps_its_deletions() {
        for step in [
            "asked", "sent", "answered", "read", "failed", "kept", "written",
        ] {
            history_page_stopped_at(step, Again::Plain).await;
        }
        history_page_stopped_at("answered", Again::Restarted).await;
        history_page_stopped_at("read", Again::Offline).await;
        history_page_stopped_at("answered", Again::Refused).await;
    }

    /// How the lost page is asked for again after the stop.
    #[cfg(not(target_family = "wasm"))]
    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Again {
        Plain,
        /// The app stops once more while the page is asked for again.
        Restarted,
        /// The homeserver cannot be reached for the first tries.
        Offline,
        /// Something in front of the homeserver refuses the first tries
        /// (400): the room is still held, and its index kept.
        Refused,
    }

    #[cfg(not(target_family = "wasm"))]
    async fn history_page_stopped_at(step: &'static str, again: Again) {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let what = format!("{step} ({again:?})");
        let page = json!({
            "chunk": [
                {
                    "type": "m.room.redaction", "event_id": "$r", "room_id": HALL,
                    "sender": "@other:example.org", "origin_server_ts": 5,
                    "redacts": "$old", "content": { "redacts": "$old" },
                },
                {
                    "type": "m.room.message", "event_id": "$m", "room_id": HALL,
                    "sender": "@other:example.org", "origin_server_ts": 1,
                    "content": { "msgtype": "m.text", "body": "zqxpaged" },
                    "unsigned": { "m.relations": { "m.replace": {
                        "type": "m.room.message", "event_id": "$e", "room_id": HALL,
                        "sender": "@other:example.org", "origin_server_ts": 2, "content": {},
                        "unsigned": { "redacted_because": {
                            "type": "m.room.redaction", "event_id": "$r2",
                            "sender": "@other:example.org", "origin_server_ts": 3,
                            "redacts": "$e", "content": { "redacts": "$e" },
                        } },
                    } } },
                },
            ],
            "start": "s1",
            "end": "s2",
        });
        // Before the stop the homeserver holds the first answer while the
        // test stops the app ("sent"). After it, every page is held until
        // the test lets it go, and fails while the homeserver is out of
        // reach.
        let arrived = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let hold = Arc::new(AtomicBool::new(step == "sent"));
        let restarted = Arc::new(AtomicBool::new(false));
        let asked_again = Arc::new(AtomicUsize::new(0));
        let answer_again = Arc::new(AtomicBool::new(false));
        let unreachable = Arc::new(AtomicUsize::new(match again {
            Again::Offline => 3,
            Again::Refused => 2,
            _ => 0,
        }));
        let refusing = again == Again::Refused;
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let (arrived, release, hold) = (arrived.clone(), release.clone(), hold.clone());
            let (restarted, asked_again, answer_again, unreachable) = (
                restarted.clone(),
                asked_again.clone(),
                answer_again.clone(),
                unreachable.clone(),
            );
            move |received| {
                let path = received.path.as_str();
                if received.method == "POST" && path.contains("/join") {
                    Some((200, json!({ "room_id": HALL })))
                } else if received.method == "GET" && path.ends_with("/messages") {
                    if received
                        .target
                        .split(['?', '&'])
                        .any(|part| part == "from=s2")
                    {
                        // Past the page, the room's first event, for the
                        // walk that finds a page from the newest event
                        // again.
                        if restarted.load(Ordering::SeqCst) && step != "written" {
                            return Some((200, json!({ "chunk": [], "start": "s2" })));
                        }
                        // Keep the checkpoint at s2 without replaying the
                        // first page's deletions as a second page.
                        return Some((
                            503,
                            json!({ "errcode": "M_UNKNOWN", "error": "next page unavailable" }),
                        ));
                    }
                    if restarted.load(Ordering::SeqCst) {
                        if step == "written" {
                            // Catching up from the newest event after restart is
                            // a separate job. Nothing new was sent while stopped.
                            // The old page and its s2 cursor must already be kept.
                            return Some((200, json!({ "start": "head", "chunk": [] })));
                        }
                        if unreachable.load(Ordering::SeqCst) > 0 {
                            unreachable.fetch_sub(1, Ordering::SeqCst);
                            return Some(if refusing {
                                (400, json!({ "errcode": "M_INVALID_PARAM", "error": "no" }))
                            } else {
                                (502, json!({ "errcode": "M_UNKNOWN", "error": "away" }))
                            });
                        }
                        asked_again.fetch_add(1, Ordering::SeqCst);
                        while !answer_again.load(Ordering::SeqCst) {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    } else if hold.swap(false, Ordering::SeqCst) {
                        arrived.store(true, Ordering::SeqCst);
                        while !release.load(Ordering::SeqCst) {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    }
                    Some((200, page.clone()))
                } else {
                    None
                }
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active.search.change(Op::SetEnabled(true)).await.unwrap();
        assert!(
            active
                .search
                .apply(
                    vec![
                        said("$old", HALL, "zqxsecret"),
                        said("$e", HALL, "zqxedited"),
                        said("$keep", HALL, "zqxkept"),
                    ],
                    Vec::new(),
                    None,
                    Vec::new(),
                    active.search.seen(),
                    None,
                )
                .await
        );
        assert_eq!(count_of(&active.search, &[HALL], "zqxsecret").await, 1);
        let job = Job::Back {
            room_id: HALL.to_owned(),
            token: None,
            epoch: 0,
        };

        // The app stops at `step`. Written: the room is picked, and the
        // history fetcher takes the job the index hands out and writes it.
        let reached = Arc::new(Notify::new());
        if step != "sent" {
            *active.search.stop_fetch_at.lock().unwrap() = Some((step, reached.clone()));
        }
        match step {
            "written" => {
                active
                    .search_set_indexing(SetIndexingParams {
                        enabled: true,
                        only_if_unset: false,
                    })
                    .await
                    .unwrap();
                active
                    .search_pick_room(PickRoomParams {
                        room_id: HALL.to_owned(),
                        picked: true,
                    })
                    .await
                    .unwrap();
                tokio::time::timeout(Duration::from_secs(30), reached.notified())
                    .await
                    .expect("the page was not written");
                assert_eq!(count_of(&active.search, &[HALL], "zqxpaged").await, 1);
            }
            "sent" => {
                let fetching = tokio::spawn({
                    let (active, job) = (active.clone(), job.clone());
                    async move {
                        let _ = fetch(&active, &job).await;
                    }
                });
                for _ in 0..400 {
                    if arrived.load(Ordering::SeqCst) {
                        break;
                    }
                    sleep(Duration::from_millis(25)).await;
                }
                assert!(arrived.load(Ordering::SeqCst), "the page was not asked for");
                fetching.abort();
                let _ = fetching.await;
            }
            "failed" => {
                assert!(
                    fetch(&active, &job).await.is_err(),
                    "the write did not fail"
                );
            }
            _ => {
                let fetching = tokio::spawn({
                    let (active, job) = (active.clone(), job.clone());
                    async move {
                        let _ = fetch(&active, &job).await;
                    }
                });
                tokio::time::timeout(Duration::from_secs(20), reached.notified())
                    .await
                    .unwrap_or_else(|_| panic!("the page never got to {step}"));
                fetching.abort();
                let _ = fetching.await;
            }
        }
        // The held answer goes to a connection no one reads any more.
        release.store(true, Ordering::SeqCst);
        drop(active);

        // What a reader of the room may see, from the first moment of a
        // start: nothing of the deleted text, ever; and nothing at all of
        // a room held until its lost page is asked for again.
        let lost = matches!(step, "asked" | "sent" | "answered" | "read" | "failed");
        async fn readable(active: &Active, terms: &str) -> u64 {
            let filter = SearchFilter {
                rooms: vec![HALL.to_owned()],
                terms: terms.to_owned(),
                ..SearchFilter::default()
            };
            match active.search_count(filter).await {
                Ok(total) => total.count,
                // Opening: nothing is shown.
                Err(_) => 0,
            }
        }
        async fn held(active: &Active, what: &str) {
            assert!(
                active
                    .search
                    .targets
                    .pending_rooms()
                    .is_some_and(|pending| pending.contains(HALL)),
                "the room was not held ({what})"
            );
            assert!(
                !active.mention_stamp(HALL).0,
                "a mention card would be read ({what})"
            );
            assert_eq!(
                readable(active, "zqxkept").await,
                0,
                "the room was searched ({what})"
            );
            assert_eq!(
                count_of(&active.search, &[HALL], "zqxkept").await,
                1,
                "the room's index lost a message ({what})"
            );
        }
        restarted.store(true, Ordering::SeqCst);
        let (mut account, mut active) = crate::account::auth::tests::restarted(account, &dir).await;
        active.search.known_for_tests().await;
        assert_eq!(
            readable(&active, "zqxsecret").await,
            0,
            "{what}: found at the start"
        );
        assert_eq!(
            readable(&active, "zqxedited").await,
            0,
            "{what}: found at the start"
        );
        if lost {
            held(&active, &what).await;
            // Asked for again, and held throughout; out of reach first.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
            while asked_again.load(Ordering::SeqCst) == 0 {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "{what}: not asked for again"
                );
                held(&active, &what).await;
                sleep(Duration::from_millis(50)).await;
            }
            assert_eq!(unreachable.load(Ordering::SeqCst), 0);
            held(&active, &what).await;
            if again == Again::Restarted {
                (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
                active.search.known_for_tests().await;
                held(&active, &format!("{what}, started again")).await;
            }
            answer_again.store(true, Ordering::SeqCst);
        }
        // Let go once the page's deletions are applied, every other
        // message of the room still there.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        while active
            .search
            .targets
            .pending_rooms()
            .is_none_or(|pending| pending.contains(HALL))
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{what}: the room stayed held"
            );
            assert_eq!(
                readable(&active, "zqxsecret").await,
                0,
                "{what}: found while held"
            );
            sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(
            readable(&active, "zqxkept").await,
            1,
            "{what}: the room's message is gone"
        );
        assert_eq!(
            readable(&active, "zqxsecret").await,
            0,
            "{what}: the deleted message is found"
        );
        assert_eq!(
            readable(&active, "zqxedited").await,
            0,
            "{what}: the deleted edit is found"
        );
        assert!(
            active.mention_stamp(HALL).0,
            "{what}: mention cards stay held"
        );
        let known = active
            .search_known_redacted(HALL, vec!["$old".to_owned(), "$e".to_owned()])
            .await
            .unwrap_or_default();
        assert!(
            known.contains("$old") && known.contains("$e"),
            "the index does not know the page's deletions ({what}): {known:?}"
        );
        if step == "written" {
            // The page and where the next one starts were written with it.
            assert_eq!(
                readable(&active, "zqxpaged").await,
                1,
                "{what}: the page is gone"
            );
            match active.search.run(Op::State).await {
                Ok(Reply::State(state)) => {
                    let room = state.rooms.iter().find(|room| room.room_id == HALL);
                    assert_eq!(
                        room.and_then(|room| room.progress.back_token.as_deref()),
                        Some("s2"),
                        "{what}: {state:?}"
                    );
                }
                other => panic!("{other:?}"),
            }
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A page of history lost to a stop that cannot be asked for again as
    /// it was is found by a walk from the room's newest event, which lets
    /// the room go only past what the page held, or past every event the
    /// index keeps of the room: a page from the newest event whose room
    /// gained many pages meanwhile, or an event sent since with an old time;
    /// a page whose token the homeserver refuses for good, the walk going on
    /// from where it got to after another stop; where the index keeps
    /// nothing of the room, to its first event all the same (the device may
    /// keep a copy of a deleted event); and a walk an earlier version kept,
    /// which ended on an old time, to the room's first event too.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_lost_page_is_found_again_past_what_it_held() {
        lost_page_found_again(Lost::Grown).await;
        lost_page_found_again(Lost::OldTime).await;
        lost_page_found_again(Lost::Refused).await;
        lost_page_found_again(Lost::Empty).await;
        lost_page_found_again(Lost::OldWalk).await;
    }

    #[cfg(not(target_family = "wasm"))]
    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Lost {
        /// From the newest event; sixty pages came since.
        Grown,
        /// From the newest event; an event since has the oldest time.
        OldTime,
        /// From a token the homeserver refuses after the stop.
        Refused,
        /// As `Refused`, in a room the index keeps nothing of.
        Empty,
        /// From a token the homeserver refuses, its walk kept as an earlier
        /// version did: on its first page, ending on an old time.
        OldWalk,
    }

    #[cfg(not(target_family = "wasm"))]
    async fn lost_page_found_again(case: Lost) {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let now = now_ms();
        let event = |id: &str, ts: u64| {
            json!({
                "type": "m.room.message", "event_id": id, "room_id": HALL,
                "sender": "@other:example.org", "origin_server_ts": ts,
                "content": { "msgtype": "m.text", "body": format!("zqxwalked {id}") },
            })
        };
        let redaction = json!({
            "type": "m.room.redaction", "event_id": "$r", "room_id": HALL,
            "sender": "@other:example.org", "origin_server_ts": 5,
            "redacts": "$old", "content": { "redacts": "$old" },
        });
        // The page the stop lost, and the room as it is after.
        let lost_page = json!({
            "chunk": [redaction, event("$m", 1)], "start": "s1", "end": "s2",
        });
        let restarted = Arc::new(AtomicBool::new(false));
        let refusals = Arc::new(AtomicUsize::new(0));
        let hold_walk = Arc::new(AtomicBool::new(case == Lost::Refused));
        let held_walk = Arc::new(AtomicBool::new(false));
        let hold_dead = Arc::new(AtomicBool::new(case == Lost::OldWalk));
        let held_dead = Arc::new(AtomicBool::new(false));
        let froms = Arc::new(Mutex::new(Vec::<String>::new()));
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let (restarted, refusals) = (restarted.clone(), refusals.clone());
            let (hold_walk, held_walk, froms) =
                (hold_walk.clone(), held_walk.clone(), froms.clone());
            let (hold_dead, held_dead) = (hold_dead.clone(), held_dead.clone());
            move |received| {
                let path = received.path.as_str();
                if received.method == "POST" && path.contains("/join") {
                    return Some((200, json!({ "room_id": HALL })));
                }
                if received.method != "GET" || !path.ends_with("/messages") {
                    return None;
                }
                let from = received
                    .target
                    .split_once('?')
                    .and_then(|(_, query)| {
                        url::form_urlencoded::parse(query.as_bytes())
                            .find(|(key, _)| key == "from")
                            .map(|(_, value)| value.into_owned())
                    })
                    .unwrap_or_default();
                if !restarted.load(Ordering::SeqCst) {
                    return Some((200, lost_page.clone()));
                }
                froms.lock().unwrap().push(from.clone());
                let empty = json!({ "chunk": [], "start": from });
                Some(match (case, from.as_str()) {
                    (Lost::Refused | Lost::Empty | Lost::OldWalk, "t-dead") => {
                        if hold_dead.load(Ordering::SeqCst) {
                            held_dead.store(true, Ordering::SeqCst);
                            while hold_dead.load(Ordering::SeqCst) {
                                std::thread::sleep(Duration::from_millis(10));
                            }
                        }
                        refusals.fetch_add(1, Ordering::SeqCst);
                        (
                            400,
                            json!({ "errcode": "M_INVALID_PARAM", "error": "Invalid token" }),
                        )
                    }
                    // Sent since, with the oldest of times: it ends nothing.
                    (Lost::Refused | Lost::Empty | Lost::OldWalk, "") => (
                        200,
                        json!({
                            "chunk": [event("$new", now), event("$forged", 0)],
                            "start": "w0", "end": "w1",
                        }),
                    ),
                    (Lost::Refused | Lost::Empty | Lost::OldWalk, "w1") => {
                        if hold_walk.load(Ordering::SeqCst) {
                            held_walk.store(true, Ordering::SeqCst);
                            while hold_walk.load(Ordering::SeqCst) {
                                std::thread::sleep(Duration::from_millis(10));
                            }
                        }
                        (
                            200,
                            json!({
                                "chunk": [redaction, event("$older", 1)], "start": "w1", "end": "w2",
                            }),
                        )
                    }
                    (Lost::Grown | Lost::OldTime, "") => {
                        let first = if case == Lost::OldTime {
                            event("$forged", 0)
                        } else {
                            event("$n0", now)
                        };
                        (200, json!({ "chunk": [first], "start": "n0", "end": "n1" }))
                    }
                    (Lost::Grown | Lost::OldTime, from) if from.starts_with('n') => {
                        let n: u32 = from[1..].parse().unwrap();
                        if n <= 60 {
                            (
                                200,
                                json!({
                                    "chunk": [event(&format!("$n{n}"), now)],
                                    "start": from,
                                    "end": format!("n{}", n + 1),
                                }),
                            )
                        } else {
                            (200, lost_page.clone())
                        }
                    }
                    _ => (200, empty),
                })
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active.search.change(Op::SetEnabled(true)).await.unwrap();
        let kept = case != Lost::Empty;
        assert!(
            !kept
                || active
                    .search
                    .apply(
                        vec![
                            said_at("$old", HALL, "zqxsecret", now),
                            said_at("$keep", HALL, "zqxkept", now)
                        ],
                        Vec::new(),
                        None,
                        Vec::new(),
                        active.search.seen(),
                        None,
                    )
                    .await
        );
        let refused = matches!(case, Lost::Refused | Lost::Empty | Lost::OldWalk);
        let job = Job::Back {
            room_id: HALL.to_owned(),
            token: refused.then(|| "t-dead".to_owned()),
            epoch: 0,
        };
        let reached = Arc::new(Notify::new());
        *active.search.stop_fetch_at.lock().unwrap() = Some(("answered", reached.clone()));
        let fetching = tokio::spawn({
            let (active, job) = (active.clone(), job.clone());
            async move {
                let _ = fetch(&active, &job).await;
            }
        });
        tokio::time::timeout(Duration::from_secs(20), reached.notified())
            .await
            .expect("the page was answered");
        fetching.abort();
        let _ = fetching.await;
        drop(active);

        let what = format!("{case:?}");
        let held = |active: &Active| {
            active
                .search
                .targets
                .pending_rooms()
                .is_none_or(|pending| pending.contains(HALL))
        };
        restarted.store(true, Ordering::SeqCst);
        let (mut account, mut active) = crate::account::auth::tests::restarted(account, &dir).await;
        active.search.known_for_tests().await;
        assert!(held(&active), "{what}: not held at the start");
        if case == Lost::OldWalk {
            // The page asked for again is on its way when the app stops,
            // with where an earlier version's walk got to kept: past
            // nothing yet, ending on the first event sent before the
            // oldest kept.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
            while !held_dead.load(Ordering::SeqCst) {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "{what}: not asked again"
                );
                sleep(Duration::from_millis(25)).await;
            }
            let lost = active.search.targets.lost_pages().await.unwrap();
            let lost = lost
                .iter()
                .find(|lost| lost.room_id == HALL)
                .expect("the page is lost");
            let old = targets::Rescan {
                room_id: HALL.to_owned(),
                token: lost.token.clone(),
                origin: lost.path.clone(),
                endpoint: None,
                from: None,
                before: now,
                need: 1,
                seen: 0,
            };
            active
                .search
                .targets
                .set_rescan(lost.seq, Some(&old))
                .await
                .unwrap();
            froms.lock().unwrap().clear();
            (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
            active.search.known_for_tests().await;
            assert!(held(&active), "{what}: not held after the second stop");
            hold_dead.store(false, Ordering::SeqCst);
        }
        if case == Lost::Refused {
            // Refused a few times, then walked from the newest event; the
            // app stops with the walk's second page on its way.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
            while !held_walk.load(Ordering::SeqCst) {
                assert!(tokio::time::Instant::now() < deadline, "{what}: not walked");
                assert!(held(&active), "{what}: let go while refused");
                sleep(Duration::from_millis(25)).await;
            }
            assert_eq!(refusals.load(Ordering::SeqCst), RECOVER_REFUSALS as usize);
            froms.lock().unwrap().clear();
            (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
            hold_walk.store(false, Ordering::SeqCst);
            active.search.known_for_tests().await;
            assert!(held(&active), "{what}: not held after the second stop");
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        while held(&active) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{what}: the room stayed held, asked from {:?}",
                froms.lock().unwrap()
            );
            sleep(Duration::from_millis(25)).await;
        }
        let known = active
            .search_known_redacted(HALL, vec!["$old".to_owned()])
            .await
            .unwrap_or_default();
        assert!(
            known.contains("$old"),
            "{what}: let go before the page's deletion"
        );
        assert_eq!(
            count_of(&active.search, &[HALL], "zqxsecret").await,
            0,
            "{what}"
        );
        assert_eq!(
            count_of(&active.search, &[HALL], "zqxkept").await,
            u64::from(kept),
            "{what}"
        );
        let froms = froms.lock().unwrap().clone();
        match case {
            Lost::Refused => {
                // Gone on from where it got to, never asking for the
                // refused page again.
                assert_eq!(froms.first().map(String::as_str), Some("w1"), "{froms:?}");
                assert!(!froms.iter().any(|from| from == "t-dead"), "{froms:?}");
                assert_eq!(refusals.load(Ordering::SeqCst), RECOVER_REFUSALS as usize);
            }
            Lost::Grown | Lost::OldTime => {
                assert!(froms.iter().any(|from| from == "s2"), "{what}: {froms:?}");
            }
            Lost::Empty => {
                assert!(froms.iter().any(|from| from == "w1"), "{froms:?}");
                assert_eq!(refusals.load(Ordering::SeqCst), RECOVER_REFUSALS as usize);
            }
            Lost::OldWalk => {
                // The kept walk went on: the refused page was never asked
                // for again.
                assert!(froms.iter().any(|from| from == "w1"), "{froms:?}");
                assert!(!froms.iter().any(|from| from == "t-dead"), "{froms:?}");
            }
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A fetch of the SDK's stopped with its answer on the way leaves its
    /// room held at the next start, its index kept, until it was asked for
    /// again and what that says was deleted is recorded; one the homeserver
    /// refuses is stood for by a walk through the room's history.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_fetch_of_the_sdk_s_stopped_on_its_way_is_asked_for_again() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        use matrix_sdk::ruma::{RoomId, event_id, uint};
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let restarted = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let (context_asked, event_asked) =
            (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let walks = Arc::new(AtomicUsize::new(0));
        let redaction = |id: &str, of: &str| {
            json!({
                "type": "m.room.redaction", "event_id": id, "room_id": HALL,
                "sender": "@other:example.org", "origin_server_ts": 5,
                "redacts": of, "content": { "redacts": of },
            })
        };
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let (restarted, release) = (restarted.clone(), release.clone());
            let (context_asked, event_asked) = (context_asked.clone(), event_asked.clone());
            let walks = walks.clone();
            move |received| {
                let path = received.path.as_str();
                if received.method == "POST" && path.contains("/join") {
                    return Some((200, json!({ "room_id": HALL })));
                }
                if received.method != "GET" {
                    return None;
                }
                let again = restarted.load(Ordering::SeqCst);
                if path.contains("/context/") {
                    context_asked.fetch_add(1, Ordering::SeqCst);
                    while !restarted.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    if !again {
                        return Some((502, json!({ "errcode": "M_UNKNOWN", "error": "gone" })));
                    }
                    while !release.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    // Not the homeserver's: nothing says what was deleted.
                    if context_asked.load(Ordering::SeqCst) == 2 {
                        return Some((200, json!({ "message": "one moment" })));
                    }
                    assert!(received.target.contains("limit=2"), "{}", received.target);
                    return Some((
                        200,
                        json!({
                            "event": {
                                "type": "m.room.message", "event_id": "$center", "room_id": HALL,
                                "sender": "@other:example.org", "origin_server_ts": 4,
                                "content": { "msgtype": "m.text", "body": "center" },
                            },
                            "events_before": [redaction("$r1", "$old1")],
                            "events_after": [], "state": [],
                        }),
                    ));
                }
                if path.contains("/event/") && path.contains("old1") {
                    // The homeserver's copy: deleted.
                    return Some((
                        200,
                        json!({
                            "type": "m.room.message", "event_id": "$old1", "room_id": HALL,
                            "sender": "@other:example.org", "origin_server_ts": 1, "content": {},
                            "unsigned": { "redacted_because": redaction("$r1", "$old1") },
                        }),
                    ));
                }
                if path.contains("/event/") {
                    event_asked.fetch_add(1, Ordering::SeqCst);
                    while !restarted.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    return Some((404, json!({ "errcode": "M_NOT_FOUND", "error": "gone" })));
                }
                if path.ends_with("/messages") && again {
                    walks.fetch_add(1, Ordering::SeqCst);
                    // The room's history, for the events refused.
                    return Some((
                        200,
                        json!({ "chunk": [redaction("$r2", "$old2")], "start": "s0" }),
                    ));
                }
                None
            }
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        active.client.join_room_by_id(&hall).await.expect("joined");
        active.search.known_for_tests().await;
        active.search.change(Op::SetEnabled(true)).await.unwrap();
        assert!(
            active
                .search
                .apply(
                    vec![
                        said("$old1", HALL, "zqxfirst"),
                        said("$old2", HALL, "zqxsecond"),
                        said("$keep", HALL, "zqxkept"),
                    ],
                    Vec::new(),
                    None,
                    Vec::new(),
                    active.search.seen(),
                    None,
                )
                .await
        );
        // This device's copy of the first, from before its deletion.
        {
            use matrix_sdk::deserialized_responses::TimelineEvent;
            use matrix_sdk_base::event_cache::store::EventCacheStoreLockState;
            let store = match active.client.event_cache_store().lock().await.unwrap() {
                EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store) => {
                    store
                }
            };
            let copy = json!({
                "type": "m.room.message", "event_id": "$old1", "room_id": HALL,
                "sender": "@other:example.org", "origin_server_ts": 1,
                "content": { "msgtype": "m.text", "body": "zqxcachedcopy" },
            });
            store
                .save_event(
                    &hall,
                    TimelineEvent::from_plaintext(Raw::from_json_string(copy.to_string()).unwrap()),
                )
                .await
                .unwrap();
        }
        // All are on their way when the app stops.
        let room = active.client.get_room(&hall).unwrap();
        let fetching = tokio::spawn({
            let room = room.clone();
            async move {
                let _ = futures_util::join!(
                    room.event_with_context(event_id!("$center"), false, uint!(2), None),
                    room.event(event_id!("$gone"), None),
                    room.event(event_id!("$lost"), None),
                );
            }
        });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while context_asked.load(Ordering::SeqCst) == 0 || event_asked.load(Ordering::SeqCst) < 2 {
            assert!(tokio::time::Instant::now() < deadline, "not asked for");
            sleep(Duration::from_millis(10)).await;
        }
        fetching.abort();
        let _ = fetching.await;
        drop((room, active));

        let held = |active: &Active| {
            active
                .search
                .targets
                .pending_rooms()
                .is_none_or(|pending| pending.contains(HALL))
        };
        restarted.store(true, Ordering::SeqCst);
        let (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
        active.search.known_for_tests().await;
        assert!(held(&active), "not held at the start");
        // While the fetch that may have told of a deletion is not found
        // again, a copy held here is not shown as it is.
        let shown = active
            .event_raw(dirac_protocol::timeline::EventParams {
                room_id: HALL.to_owned(),
                event_id: "$old1".to_owned(),
                fresh: false,
            })
            .await
            .unwrap_or(Value::Null);
        let still_held = held(&active);
        // Let go before asserting: a failure must not leave the fixture's
        // answer waiting for ever.
        release.store(true, Ordering::SeqCst);
        assert!(
            !shown.to_string().contains("zqxcachedcopy"),
            "shown before the lost fetch was found again: {shown}"
        );
        assert!(still_held, "let go before the fetch was asked for again");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        while held(&active) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the room stayed held"
            );
            sleep(Duration::from_millis(25)).await;
        }
        let known = active
            .search_known_redacted(HALL, vec!["$old1".to_owned(), "$old2".to_owned()])
            .await
            .unwrap_or_default();
        assert_eq!(
            known.len(),
            2,
            "let go before the fetches' deletions: {known:?}"
        );
        assert_eq!(count_of(&active.search, &[HALL], "zqxfirst").await, 0);
        assert_eq!(count_of(&active.search, &[HALL], "zqxsecond").await, 0);
        assert_eq!(count_of(&active.search, &[HALL], "zqxkept").await, 1);
        assert_eq!(
            context_asked.load(Ordering::SeqCst),
            3,
            "asked for again until the homeserver answered"
        );
        assert_eq!(
            event_asked.load(Ordering::SeqCst),
            2 * (1 + RECOVER_REFUSALS as usize),
            "refused, then given up"
        );
        assert_eq!(walks.load(Ordering::SeqCst), 1, "one walk for both");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_walk_refused_again_and_again_starts_less_and_less_often() {
        assert_eq!(restart_pause(1), Duration::ZERO);
        assert_eq!(restart_pause(2), RECOVER_RESTART_PAUSE);
        assert_eq!(restart_pause(3), RECOVER_RESTART_PAUSE * 2);
        assert_eq!(restart_pause(u32::MAX), RECOVER_LONGEST_RESTART_PAUSE);
    }

    #[test]
    fn only_what_the_endpoint_answers_with_says_nothing_was_deleted() {
        use serde_json::json;
        let room = "/_matrix/client/v3/rooms/!r:x";
        let event = json!({ "event_id": "$e", "type": "m.room.message" });
        for (path, answer) in [
            ("messages?dir=b", json!({ "chunk": [] })),
            ("context/$e?limit=2", json!({ "event": event })),
            ("event/$e", event.clone()),
            ("state", json!([])),
            ("state/m.room.name", json!({ "name": "Hall" })),
        ] {
            let path = format!("{room}/{path}");
            assert!(answers_request(&path, &answer), "{path}");
            assert!(!answers_request(&path, &Value::Null), "{path}");
        }
        for path in ["messages", "members", "context/$e", "event/$e"] {
            let path = format!("{room}/{path}");
            assert!(
                !answers_request(&path, &json!({ "message": "wait" })),
                "{path}"
            );
        }
        let relations = "/_matrix/client/v1/rooms/!r:x/relations/$root/m.thread?dir=b";
        assert!(answers_request(relations, &json!({ "chunk": [] })));
        assert!(!answers_request(relations, &json!({})));
    }

    #[test]
    fn a_lost_fetch_is_asked_for_again_by_what_its_request_names() {
        let room = "/_matrix/client/v3/rooms/!r:x";
        for (path, kind) in [
            (format!("{room}/event/$e"), ReplayKind::Again),
            (format!("{room}/context/$e?limit=5"), ReplayKind::Again),
            (
                format!("{room}/messages?from=t1&dir=b&limit=20"),
                ReplayKind::Again,
            ),
            (format!("{room}/messages?dir=f&limit=20"), ReplayKind::Again),
            (
                format!("{room}/messages?dir=b&limit=20"),
                ReplayKind::Newest { need: 20 },
            ),
            (
                "/_matrix/client/v1/rooms/!r:x/relations/$root/m.thread?dir=b".to_owned(),
                ReplayKind::Newest { need: PAGE },
            ),
            (
                "/_matrix/client/v1/rooms/!r:x/relations/$root?from=n&dir=b".to_owned(),
                ReplayKind::Again,
            ),
            (
                "/_matrix/client/v1/rooms/!r:x/threads?limit=3".to_owned(),
                ReplayKind::Newest { need: 3 },
            ),
            (String::new(), ReplayKind::Unknown),
            ("rooms/!r:x/event".to_owned(), ReplayKind::Unknown),
        ] {
            assert_eq!(replay_kind(&path), kind, "{path}");
        }
        // A thread is as new as its latest event.
        let root = serde_json::json!({
            "origin_server_ts": 1,
            "unsigned": { "m.relations": { "m.thread": { "latest_event": {
                "origin_server_ts": 9,
            } } } },
        });
        assert_eq!(latest_time(&root), 9);
        assert_eq!(latest_time(&serde_json::json!({})), u64::MAX);
    }

    /// An index that exists but cannot answer now may know an event
    /// redacted that the SDK's copies do not: it knows no less than they
    /// do only where no index can be kept.
    #[test]
    fn an_index_that_cannot_answer_knows_no_tombstones_less() {
        for why in [
            IndexUnavailable::Opening,
            IndexUnavailable::Busy,
            IndexUnavailable::Failed,
            IndexUnavailable::Unreadable,
            IndexUnavailable::Newer,
        ] {
            assert_eq!(tombstones(Err(IndexError::Unavailable(why))), None);
        }
        assert_eq!(tombstones(Err(IndexError::Failed("gone".to_owned()))), None);
        assert_eq!(
            tombstones(Err(IndexError::Unavailable(IndexUnavailable::NoStorage))),
            Some(HashSet::new())
        );
        assert_eq!(
            tombstones(Ok(Reply::Strings(vec!["$a".to_owned()]))),
            Some(HashSet::from(["$a".to_owned()]))
        );
    }

    /// The SDK's copy of an event and of its edit, with the edit already
    /// deleted as far as the search index knows: while the index is busy,
    /// the edit is not passed as checked, and once it answers, it is
    /// dropped.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_edit_the_index_cannot_check_is_not_passed_as_checked() {
        use matrix_sdk::ruma::{RoomId, event_id};
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.method == "GET" && path.contains("/event/") {
                Some((
                    200,
                    json!({
                        "type": "m.room.message", "event_id": "$m", "room_id": HALL,
                        "sender": "@other:example.org", "origin_server_ts": 1,
                        "content": { "msgtype": "m.text", "body": "hello @me:example.org" },
                        "unsigned": { "m.relations": { "m.replace": {
                            "type": "m.room.message", "event_id": "$e", "room_id": HALL,
                            "sender": "@other:example.org", "origin_server_ts": 2,
                            "content": {
                                "msgtype": "m.text", "body": "* the secret",
                                "m.new_content": { "msgtype": "m.text", "body": "the secret" },
                                "m.relates_to": { "rel_type": "m.replace", "event_id": "$m" },
                            },
                        } } },
                    }),
                ))
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        // The index knows the edit deleted.
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![Change::Redaction {
                        room_id: HALL.to_owned(),
                        event_id: "$e".to_owned(),
                    }],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None
                )
                .await
        );
        assert!(matches!(
            active.search.run(Op::Redacted { room_id: HALL.to_owned(), event_ids: vec!["$e".to_owned()] }).await,
            Ok(Reply::Strings(known)) if known == ["$e"]
        ));

        let Transport::Thread { requests, .. } = &active.search.transport else {
            panic!("not an index of its own");
        };
        let (full, held) = std::sync::mpsc::sync_channel::<Queued>(0);
        let working = requests.lock().unwrap().replace(full);
        let (_, _, shown, checked) = active
            .with_latest_edit(&room, event_id!("$m"), false)
            .await
            .unwrap();
        assert!(
            !checked,
            "an edit the busy index could not check: {shown:?}"
        );

        *requests.lock().unwrap() = working;
        drop(held);
        let (_, _, shown, checked) = active
            .with_latest_edit(&room, event_id!("$m"), false)
            .await
            .unwrap();
        assert!(checked);
        assert_eq!(shown, None, "the deleted edit is not what it reads as");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The index learns that a message and an edit were deleted (its own
    /// page of history, here a target recorded as one would) while this
    /// device's copies of them do not say so: the event a reader asks for
    /// (`event.raw`, an event item, a reply's preview) comes as its
    /// deletion leaves it, and a message whose bundled edit was deleted
    /// comes without it; also while the deletion still waits for the index.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_copy_held_here_shows_what_the_index_knows_deleted() {
        use dirac_protocol::timeline::EventParams;
        use matrix_sdk::{
            deserialized_responses::TimelineEvent,
            ruma::{OwnedRoomId, RoomId, room_id},
        };
        use matrix_sdk_base::{
            event_cache::store::EventCacheStoreLockState,
            store::redaction_targets::RedactionTargetsWrite,
        };
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            (received.method == "POST" && path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active.search.change(Op::SetEnabled(true)).await.unwrap();
        // This device's copies, from before.
        let copies = [
            json!({
                "type": "m.room.message", "event_id": "$m", "room_id": HALL,
                "sender": "@other:example.org", "origin_server_ts": 1,
                "content": { "msgtype": "m.text", "body": "zqxsecret" },
            }),
            json!({
                "type": "m.room.message", "event_id": "$n", "room_id": HALL,
                "sender": "@other:example.org", "origin_server_ts": 2,
                "content": { "msgtype": "m.text", "body": "zqxfirst" },
                "unsigned": { "m.relations": { "m.replace": {
                    "type": "m.room.message", "event_id": "$e", "room_id": HALL,
                    "sender": "@other:example.org", "origin_server_ts": 3,
                    "content": {
                        "msgtype": "m.text", "body": "* zqxedited",
                        "m.new_content": { "msgtype": "m.text", "body": "zqxedited" },
                        "m.relates_to": { "rel_type": "m.replace", "event_id": "$n" },
                    },
                } } },
            }),
        ];
        {
            let store = match active.client.event_cache_store().lock().await.unwrap() {
                EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store) => {
                    store
                }
            };
            for copy in &copies {
                store
                    .save_event(
                        room_id!("!hall:example.org"),
                        TimelineEvent::from_plaintext(
                            Raw::from_json_string(copy.to_string()).unwrap(),
                        ),
                    )
                    .await
                    .unwrap();
            }
        }
        let raw = |event_id: &'static str| {
            let active = active.clone();
            async move {
                active
                    .event_raw(EventParams {
                        room_id: HALL.to_owned(),
                        event_id: event_id.to_owned(),
                        fresh: false,
                    })
                    .await
                    .unwrap()
            }
        };
        assert_eq!(
            raw("$m").await["content"]["body"],
            "zqxsecret",
            "this device's copy"
        );

        // The deletions, recorded as the index's own page records them.
        let hall: OwnedRoomId = HALL.try_into().unwrap();
        let mut write = RedactionTargetsWrite::default();
        write
            .events
            .entry(hall)
            .or_default()
            .extend(["$m", "$e"].map(|id| id.try_into().unwrap()));
        active
            .client
            .redaction_targets()
            .record(write)
            .await
            .unwrap();
        for when in ["waiting", "applied"] {
            if when == "applied" {
                let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
                while !active
                    .search_known_redacted(HALL, vec!["$m".to_owned(), "$e".to_owned()])
                    .await
                    .is_some_and(|known| known.len() == 2)
                {
                    assert!(tokio::time::Instant::now() < deadline, "not applied");
                    sleep(Duration::from_millis(25)).await;
                }
            }
            let deleted = raw("$m").await;
            assert!(
                deleted["content"]
                    .as_object()
                    .is_some_and(serde_json::Map::is_empty),
                "{when}: the deleted message is shown: {deleted}"
            );
            let edited = raw("$n").await;
            assert_eq!(edited["content"]["body"], "zqxfirst", "{when}: {edited}");
            assert!(
                edited.pointer("/unsigned/m.relations/m.replace").is_none(),
                "{when}: the deleted edit is shown: {edited}"
            );
            let item = active
                .one_event_item(EventParams {
                    room_id: HALL.to_owned(),
                    event_id: "$m".to_owned(),
                    fresh: false,
                })
                .await;
            assert!(
                !format!("{item:?}").contains("zqxsecret"),
                "{when}: the deleted message is an item: {item:?}"
            );
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A reader of a copy held here never shows it while it cannot be told
    /// that it was not deleted: a deletion that moves from the waiting
    /// targets into the index between the reader's two look-ups, one past
    /// the first ten thousand targets waiting, a look-up of the index that
    /// fails, a target naming the whole room. Where it cannot be told, the
    /// homeserver's copy is shown, or nothing of the copy here.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_copy_held_here_is_shown_only_where_it_is_known_not_deleted() {
        use dirac_protocol::timeline::EventParams;
        use matrix_sdk::{
            deserialized_responses::TimelineEvent,
            ruma::{OwnedRoomId, RoomId, room_id},
        };
        use matrix_sdk_base::{
            event_cache::store::EventCacheStoreLockState,
            store::redaction_targets::RedactionTargetsWrite,
        };
        use serde_json::json;

        /// Over ten thousand targets are applied: seconds alone, minutes on
        /// a machine with much else to do. Only a failure runs it out.
        const LONG: Duration = Duration::from_secs(300);
        const HALL: &str = "!hall:example.org";
        let answer_fresh = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let fresh = answer_fresh.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.method == "GET" && path.contains("/event/") {
                // The homeserver's copy: deleted.
                fresh.load(std::sync::atomic::Ordering::SeqCst).then(|| {
                    let id = path.rsplit('/').next().unwrap().replace("%24", "$");
                    (
                        200,
                        json!({
                            "type": "m.room.message", "event_id": id, "room_id": HALL,
                            "sender": "@other:example.org", "origin_server_ts": 1,
                            "content": {},
                            "unsigned": { "redacted_because": {
                                "type": "m.room.redaction", "event_id": "$gone",
                                "sender": "@other:example.org", "origin_server_ts": 2,
                                "redacts": id, "content": { "redacts": id },
                            } },
                        }),
                    )
                })
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active.search.change(Op::SetEnabled(true)).await.unwrap();
        let ids = ["$m1", "$m2", "$m3", "$m4", "$m5"];
        {
            let store = match active.client.event_cache_store().lock().await.unwrap() {
                EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store) => {
                    store
                }
            };
            for id in ids {
                let copy = json!({
                    "type": "m.room.message", "event_id": id, "room_id": HALL,
                    "sender": "@other:example.org", "origin_server_ts": 1,
                    "content": { "msgtype": "m.text", "body": format!("zqxsecret {id}") },
                });
                store
                    .save_event(
                        room_id!("!hall:example.org"),
                        TimelineEvent::from_plaintext(
                            Raw::from_json_string(copy.to_string()).unwrap(),
                        ),
                    )
                    .await
                    .unwrap();
            }
        }
        let raw = |event_id: &'static str| {
            let active = active.clone();
            async move {
                active
                    .event_raw(EventParams {
                        room_id: HALL.to_owned(),
                        event_id: event_id.to_owned(),
                        fresh: false,
                    })
                    .await
                    // Not there at all: nothing shown either.
                    .unwrap_or(Value::Null)
            }
        };
        let hidden = |shown: &Value| !shown.to_string().contains("zqxsecret");
        let hall: OwnedRoomId = HALL.try_into().unwrap();
        let record = |write: RedactionTargetsWrite| {
            let active = active.clone();
            async move {
                active
                    .client
                    .redaction_targets()
                    .record(write)
                    .await
                    .unwrap();
            }
        };
        let event_write = |room: &OwnedRoomId, ids: &[String]| {
            let mut write = RedactionTargetsWrite::default();
            write
                .events
                .entry(room.clone())
                .or_default()
                .extend(ids.iter().map(|id| id.as_str().try_into().unwrap()));
            write
        };
        let applied = |id: &'static str| {
            let active = active.clone();
            async move {
                let deadline = tokio::time::Instant::now() + LONG;
                while !active
                    .search_known_redacted(HALL, vec![id.to_owned()])
                    .await
                    .is_some_and(|known| known.contains(id))
                    || active
                        .search
                        .targets
                        .pending_rooms()
                        .is_none_or(|pending| pending.contains(HALL))
                {
                    assert!(tokio::time::Instant::now() < deadline, "{id} not applied");
                    sleep(Duration::from_millis(25)).await;
                }
            }
        };
        assert!(!hidden(&raw("$m1").await), "this device's copy");

        // The deletion of $m1 waits, the drainer held, while the reader
        // makes its first look-up; then it is applied and let go of, and
        // the reader makes its second.
        let held = active.search.drain_held.write().await;
        record(event_write(&hall, &["$m1".to_owned()])).await;
        let (reached, resume) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *active.search.known_between.lock().unwrap() = Some((reached.clone(), resume.clone()));
        let reader = tokio::spawn(raw("$m1"));
        reached.notified().await;
        drop(held);
        applied("$m1").await;
        resume.notify_one();
        let shown = reader.await.unwrap();
        assert!(hidden(&shown), "moving into the index: {shown}");

        // Past the first ten thousand targets waiting.
        let held = active.search.drain_held.write().await;
        let other: OwnedRoomId = "!other:example.org".try_into().unwrap();
        let many: Vec<String> = (0..10_001).map(|n| format!("$o{n}")).collect();
        record(event_write(&other, &many)).await;
        record(event_write(&hall, &["$m2".to_owned()])).await;
        let shown = raw("$m2").await;
        assert!(hidden(&shown), "past the first targets: {shown}");
        drop(held);
        applied("$m2").await;

        // The index cannot say: the homeserver's copy, or nothing.
        active
            .search
            .tombstones_fail
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let shown = raw("$m3").await;
        assert!(
            hidden(&shown),
            "the index failed, no homeserver copy: {shown}"
        );
        answer_fresh.store(true, std::sync::atomic::Ordering::SeqCst);
        let shown = raw("$m3").await;
        assert!(
            hidden(&shown) && shown["unsigned"]["redacted_because"].is_object(),
            "the index failed: the homeserver's copy: {shown}"
        );
        active
            .search
            .tombstones_fail
            .store(false, std::sync::atomic::Ordering::SeqCst);
        answer_fresh.store(false, std::sync::atomic::Ordering::SeqCst);

        // A target naming the whole room.
        let held = active.search.drain_held.write().await;
        let mut write = RedactionTargetsWrite::default();
        write.rooms.insert(hall.clone());
        record(write).await;
        let shown = raw("$m4").await;
        assert!(hidden(&shown), "the room's target: {shown}");
        drop(held);

        // Nothing known of $m5 once the room's target was applied: still
        // not this device's copy, as the invalidation's deletions are not
        // known one by one.
        let deadline = tokio::time::Instant::now() + LONG;
        while active.search_repaired(HALL, None).await != Some(true) {
            assert!(tokio::time::Instant::now() < deadline, "not invalidated");
            sleep(Duration::from_millis(25)).await;
        }
        let shown = raw("$m5").await;
        assert!(hidden(&shown), "after the room's invalidation: {shown}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Readers of the homeserver's answers that learn a message was deleted
    /// write it down for the search index before they show anything: the
    /// list of notifications, which strips a deleted message's content
    /// without the mark its own copy would carry, a raw read of a room,
    /// and the notification client's verdict on a pushed event.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_other_readers_learn_was_deleted_leaves_the_index() {
        use dirac_protocol::{RawRequestParams, notifications::ListNotificationsParams};
        use matrix_sdk::ruma::{RoomId, time::Instant};
        use matrix_sdk_base::store::redaction_targets::RedactionTargetKind;
        use serde_json::json;

        use crate::{
            account::auth::tests::signed_in,
            push::{Push, PushOutcome},
        };

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, requests) = signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.ends_with("/sync") && received.body["conn_id"] == "notifications" {
                // This sync uses the notification client's own memory store.
                Some((
                    200,
                    json!({
                        "pos": "notification-position",
                        "rooms": { HALL: { "timeline": [{
                            "type": "m.room.message", "event_id": "$pushed",
                            "sender": "@other:example.org", "origin_server_ts": 4,
                            "content": {},
                            "unsigned": { "redacted_because": {
                                "type": "m.room.redaction", "event_id": "$push-redaction",
                                "sender": "@other:example.org", "origin_server_ts": 5,
                                "redacts": "$pushed", "content": { "redacts": "$pushed" },
                            } },
                        }] } },
                    }),
                ))
            } else if received.method == "GET" && path.ends_with("/notifications") {
                Some((
                    200,
                    json!({ "notifications": [{
                        "room_id": HALL, "read": false, "ts": 5, "actions": ["notify"],
                        "event": {
                            "type": "m.room.message", "event_id": "$listed", "room_id": HALL,
                            "sender": "@other:example.org", "origin_server_ts": 1,
                            "content": {},
                        },
                    }] }),
                ))
            } else if received.method == "GET" && path.contains("/context/") {
                Some((
                    200,
                    json!({
                        "event": {
                            "type": "m.room.message", "event_id": "$center", "room_id": HALL,
                            "sender": "@other:example.org", "origin_server_ts": 2,
                            "content": { "msgtype": "m.text", "body": "center" },
                        },
                        "events_before": [{
                            "type": "m.room.redaction", "event_id": "$r", "room_id": HALL,
                            "sender": "@other:example.org", "origin_server_ts": 3,
                            "redacts": "$raw", "content": { "redacts": "$raw" },
                        }],
                        "events_after": [],
                        "state": [],
                    }),
                ))
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active.search.change(Op::SetEnabled(true)).await.unwrap();
        assert!(
            active
                .search
                .apply(
                    vec![
                        said("$listed", HALL, "zqxlisted"),
                        said("$raw", HALL, "zqxraw"),
                        said("$pushed", HALL, "zqxpushed"),
                        said("$keep", HALL, "zqxkept"),
                    ],
                    Vec::new(),
                    None,
                    Vec::new(),
                    active.search.seen(),
                    None,
                )
                .await
        );
        assert_eq!(count_of(&active.search, &[HALL], "zqxpushed").await, 1);
        let push = Push {
            tag: "test".to_owned(),
            room_id: Some(HALL.to_owned()),
            event_id: Some("$pushed".to_owned()),
            unread: None,
            high_priority: false,
        };
        // Found deleted, what an earlier run may have told of it is taken
        // down, and the push is done once a notifier confirmed that.
        let mut clears = active.pushes.read_elsewhere_for_tests();
        let _notifier = active.pushes.acknowledger();
        let pushed = tokio::spawn({
            let (active, push) = (active.clone(), push.clone());
            async move {
                active
                    .handle_push(&push, Instant::now() + Duration::from_secs(10))
                    .await
            }
        });
        let clear = tokio::time::timeout(Duration::from_secs(10), clears.recv())
            .await
            .expect("the deleted push was taken down")
            .expect("the take-down went out");
        assert_eq!(clear.event_id.as_deref(), Some("$pushed"));
        active.pushes.ack(dirac_protocol::notifications::AckParams {
            event_ids: Vec::new(),
            read_elsewhere: vec![clear.seq],
        });
        assert_eq!(pushed.await.unwrap(), PushOutcome::Nothing);
        assert!(
            !requests.lock().unwrap().iter().any(|request| {
                request.contains("pushed")
                    && (request.contains("/context/") || request.contains("/event/"))
            }),
            "the SDK verdict must come from the notification sync"
        );
        let kept = active
            .client
            .redaction_targets()
            .read(1_000)
            .await
            .unwrap()
            .iter()
            .any(|target| {
                target.room_id.as_deref().is_some_and(|room| room.as_str() == HALL)
                    && matches!(&target.kind, RedactionTargetKind::Event(id) if id.as_str() == "$pushed")
            });
        assert!(
            kept || count_of(&active.search, &[HALL], "zqxpushed").await == 0,
            "the push returned before its deletion reached the search index"
        );
        // The sender is ignored by now: the list shows nothing of theirs, and
        // still writes down that their message was deleted.
        {
            use matrix_sdk::ruma::{events::GlobalAccountDataEventType, serde::Raw};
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
                    .is_user_ignored(matrix_sdk::ruma::user_id!("@other:example.org"))
                    .await
            );
        }
        let page = active
            .list_notifications(ListNotificationsParams {
                from: None,
                limit: 10,
                only_highlights: false,
            })
            .await
            .unwrap();
        assert!(
            !format!("{page:?}").contains("@other:example.org"),
            "the list shows an ignored sender: {page:?}"
        );
        active
            .raw_request(RawRequestParams {
                method: "GET".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{HALL}/context/$center"),
                query: None,
                body: None,
            })
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        for gone in ["zqxlisted", "zqxraw", "zqxpushed"] {
            while count_of(&active.search, &[HALL], gone).await != 0 {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "{gone}: a deleted message stayed in the index"
                );
                sleep(Duration::from_millis(25)).await;
            }
        }
        assert_eq!(count_of(&active.search, &[HALL], "zqxkept").await, 1);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Where the index applied an invalidation of a room, a Recent Mentions
    /// card is read from the homeserver: this device's copy, from before
    /// the message was deleted, is not shown.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_mention_card_of_an_invalidated_room_is_read_from_the_homeserver() {
        use dirac_protocol::timeline::MentionParams;
        use matrix_sdk::{
            deserialized_responses::TimelineEvent,
            ruma::{OwnedRoomId, RoomId, room_id},
        };
        use matrix_sdk_base::{
            event_cache::store::EventCacheStoreLockState,
            store::redaction_targets::RedactionTargetsWrite,
        };
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if received.method == "GET" && path.contains("/event/") {
                // The homeserver's copy says it was deleted.
                Some((
                    200,
                    json!({
                        "type": "m.room.message", "event_id": "$m", "room_id": HALL,
                        "sender": "@other:example.org", "origin_server_ts": 1,
                        "content": {},
                        "unsigned": { "redacted_because": {
                            "type": "m.room.redaction", "event_id": "$r",
                            "sender": "@other:example.org", "origin_server_ts": 2,
                            "redacts": "$m", "content": { "redacts": "$m" },
                        } },
                    }),
                ))
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        // This device's copy, from before.
        let copy = json!({
            "type": "m.room.message", "event_id": "$m", "room_id": HALL,
            "sender": "@other:example.org", "origin_server_ts": 1,
            "content": {
                "msgtype": "m.text", "body": "@me:example.org the secret",
                "m.mentions": { "user_ids": ["@me:example.org"] },
            },
        });
        {
            let store = match active.client.event_cache_store().lock().await.unwrap() {
                EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store) => {
                    store
                }
            };
            store
                .save_event(
                    room_id!("!hall:example.org"),
                    TimelineEvent::from_plaintext(Raw::from_json_string(copy.to_string()).unwrap()),
                )
                .await
                .unwrap();
        }
        let card = || async {
            active
                .mention(MentionParams {
                    room_id: HALL.to_owned(),
                    event_id: "$m".to_owned(),
                    names: false,
                })
                .await
                .unwrap()
        };
        let fetched = || {
            log.lock()
                .unwrap()
                .iter()
                .filter(|line| line.contains("/event/"))
                .count()
        };
        let before = card().await;
        assert!(
            before.item.is_some(),
            "this device's copy: {before:?}, {} fetched",
            fetched()
        );
        assert_eq!(fetched(), 0);

        // An invalidation of the room, as a repair writes, applied.
        let hall: OwnedRoomId = HALL.try_into().unwrap();
        active
            .client
            .redaction_targets()
            .record(RedactionTargetsWrite {
                rooms: [hall].into(),
                ..Default::default()
            })
            .await
            .unwrap();
        let mut applied = false;
        for _ in 0..400 {
            if active
                .search
                .targets
                .pending_rooms()
                .is_some_and(|pending| pending.is_empty())
            {
                applied = true;
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert!(applied, "the invalidation was not applied");
        let after = card().await;
        assert!(after.item.is_none() && !after.withheld, "{after:?}");
        assert!(fetched() > 0, "the card was not read from the homeserver");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A message that came while the index took no writes, as on a full disk,
    /// is fetched once it does, also in a room not picked, and whatever came
    /// in the meantime.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_a_full_disk_kept_out_goes_in_once_there_is_room() {
        use matrix_sdk::config::SyncSettings;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let said = |id: &str| {
            json!({
                "type": "m.room.message", "event_id": format!("${id}"),
                "sender": "@other:example.org", "origin_server_ts": now_ms(),
                "content": { "msgtype": "m.text", "body": format!("zqx{id}") },
            })
        };
        // What the homeserver has of the room, the newest last, and how
        // much of it a sync brought.
        let history = Arc::new(Mutex::new((Vec::<Value>::new(), 0)));
        let (account, active, dir, log) = crate::account::auth::tests::signed_in({
            let history = history.clone();
            move |received| {
                if received.method != "GET" {
                    return None;
                }
                let mut history = history.lock().unwrap();
                if received.path.ends_with("/v3/sync") {
                    let new = history.0[history.1..].to_vec();
                    history.1 = history.0.len();
                    return Some((
                        200,
                        json!({
                            "next_batch": format!("s{}", history.1),
                            "rooms": { "join": { HALL: {
                                "state": { "events": [{
                                    "type": "m.room.encryption", "state_key": "",
                                    "event_id": "$sealed", "sender": "@other:example.org",
                                    "origin_server_ts": 1,
                                    "content": { "algorithm": "m.megolm.v1.aes-sha2" },
                                }] },
                                "timeline": { "events": new },
                            } } },
                        }),
                    ));
                }
                let mut page = history.0.clone();
                page.reverse();
                (received.path.ends_with("/messages"))
                    .then(|| (200, json!({ "start": "a", "end": "b", "chunk": page })))
            }
        })
        .await;
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let Transport::Thread { path, .. } = &active.search.transport else {
            panic!("an index of its own");
        };
        let disk = rusqlite::Connection::open(path).unwrap();
        disk.busy_timeout(Duration::from_secs(5)).unwrap();
        let refuse = |table: &str| {
            disk.execute_batch(&format!(
                "CREATE TRIGGER full_{table} BEFORE INSERT ON {table}
                 BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;"
            ))
            .unwrap();
        };
        let come = async |id: &str| {
            history.lock().unwrap().0.push(said(id));
            let settings = SyncSettings::default();
            active.client.sync_once(settings).await.unwrap();
        };
        let found = async |id: &str| {
            for _ in 0..200 {
                if count_of(&active.search, &[HALL], &format!("zqx{id}")).await == 1 {
                    return true;
                }
                sleep(Duration::from_millis(25)).await;
            }
            false
        };
        come("first").await;
        assert!(found("first").await);
        let pages = || {
            let log = log.lock().unwrap();
            log.iter().filter(|url| url.contains("/messages")).count()
        };
        let asked = pages();

        refuse("messages");
        refuse("gaps");
        come("lost").await;
        for _ in 0..200 {
            if active.search.missed.lock().unwrap().contains(HALL) {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        // Room for the next message, not yet for the note of what is
        // missing: the room's head stays before it.
        disk.execute_batch("DROP TRIGGER full_messages").unwrap();
        come("second").await;
        assert!(found("second").await);
        disk.execute_batch("DROP TRIGGER full_gaps").unwrap();
        come("third").await;
        assert!(found("third").await);
        assert!(found("lost").await, "missing from the search for good");
        // In one request.
        assert_eq!(pages() - asked, 1);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A redaction the index missed but the SDK's own stores hold: the hit
    /// is not shown, and the message leaves the index.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_redaction_the_index_missed_is_noticed_when_read() {
        use dirac_index::model::{Body, Message, MessageKind};
        use matrix_sdk::{
            deserialized_responses::TimelineEvent,
            ruma::{RoomId, room_id},
        };
        use matrix_sdk_base::event_cache::store::EventCacheStoreLockState;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let message = |id: &str| Message {
            event_id: id.to_owned(),
            room_id: HALL.to_owned(),
            sender: "@other:example.org".to_owned(),
            ts: now_ms(),
            event_type: "m.room.message".to_owned(),
            kind: MessageKind::Message,
            thread_root: None,
            reply_to: None,
            body: Body {
                text: "a word too many".to_owned(),
                ..Body::default()
            },
        };
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![
                        Change::Message(message("$said")),
                        Change::Message(message("$kept"))
                    ],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None
                )
                .await
        );
        // The SDK holds the message redacted; the index never heard.
        let redacted = json!({
            "type": "m.room.message", "event_id": "$said",
            "sender": "@other:example.org", "origin_server_ts": 1,
            "room_id": HALL, "content": {},
            "unsigned": { "redacted_because": {
                "type": "m.room.redaction", "event_id": "$redaction",
                "sender": "@other:example.org", "origin_server_ts": 2,
                "redacts": "$said", "content": {},
            } },
        });
        {
            let store = match active.client.event_cache_store().lock().await.unwrap() {
                EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store) => {
                    store
                }
            };
            store
                .save_event(
                    room_id!("!hall:example.org"),
                    TimelineEvent::from_plaintext(
                        Raw::from_json_string(redacted.to_string()).unwrap(),
                    ),
                )
                .await
                .unwrap();
        }
        let search = || async {
            let page = active
                .search_messages(SearchParams {
                    filter: SearchFilter {
                        rooms: vec![HALL.to_owned()],
                        terms: "word".to_owned(),
                        ..SearchFilter::default()
                    },
                    limit: 10,
                    ..SearchParams::default()
                })
                .await
                .unwrap();
            page.results
                .iter()
                .filter_map(|hit| Some(hit.event.get("event_id")?.as_str()?.to_owned()))
                .collect::<Vec<_>>()
        };
        // Never shown; the room is withheld until the index applied it,
        // then read again without it.
        let mut found = Vec::new();
        for _ in 0..200 {
            found = search().await;
            assert!(!found.contains(&"$said".to_owned()), "{found:?}");
            if !found.is_empty() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(found, ["$kept"]);
        // It left the index too, not only the page.
        let left = active
            .search
            .run(Op::Message(MessageParams {
                room_id: HALL.to_owned(),
                event_id: "$said".to_owned(),
                debug_filter: None,
            }))
            .await;
        assert!(matches!(left, Ok(Reply::Hit(None))), "{left:?}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A hit whose text comes from an edit the SDK's event store cannot be
    /// asked about is not shown: the search and the read of one message
    /// answer busy, with no text at all.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_hit_the_sdk_cannot_check_is_busy_and_shows_nothing() {
        use dirac_index::model::{Body, Edit};
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let text = "zqxbusy as edited".to_owned();
        let edit = Change::Edit(Edit {
            event_id: "$edit".to_owned(),
            room_id: HALL.to_owned(),
            target: "$said".to_owned(),
            sender: "@other:example.org".to_owned(),
            ts: 2,
            body: Body {
                content: json!({ "msgtype": "m.text", "body": text }),
                text,
                msgtype: Some("m.text".to_owned()),
                ..Body::default()
            },
        });
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![said("$said", HALL, "zqxbusy"), edit],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None,
                )
                .await
        );
        let search = || {
            active.search_messages(SearchParams {
                filter: SearchFilter {
                    rooms: vec![HALL.to_owned()],
                    terms: "zqxbusy".to_owned(),
                    ..SearchFilter::default()
                },
                limit: 10,
                ..SearchParams::default()
            })
        };
        let message = || {
            active.search_message(MessageParams {
                room_id: HALL.to_owned(),
                event_id: "$said".to_owned(),
                debug_filter: None,
            })
        };
        // Checked, it is shown with the edit's text.
        let page = search().await.unwrap();
        assert_eq!(page.results.len(), 1);
        assert_eq!(page.results[0].edited_by.as_deref(), Some("$edit"));
        assert!(message().await.unwrap().hit.is_some());
        // The edit cannot be looked up: busy, and nothing of it.
        *active.search.failing_lookup.lock().unwrap() = Some("$edit".to_owned());
        let busy = search().await.unwrap_err();
        assert!(busy.message.contains("busy"), "{busy:?}");
        let busy = message().await.unwrap_err();
        assert!(busy.message.contains("busy"), "{busy:?}");
        *active.search.failing_lookup.lock().unwrap() = None;
        assert_eq!(search().await.unwrap().results.len(), 1);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The targets are applied in order: an event's redaction, then a
    /// room's invalidation, each once, and acknowledged; the rooms are
    /// withheld from reads until then.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn targets_are_applied_in_order_and_withhold_their_rooms_until_then() {
        let dir = std::env::temp_dir().join(format!("dirac-targets-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let host: Arc<dyn Host> = Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        let search = SearchIndex::open(
            &host,
            &host.store_location("slot", crate::host::Stores::Legacy),
            "@me:example.org DEVICE".to_owned(),
            false,
            None,
        );
        search.change(Op::SetEnabled(true)).await.unwrap();
        search.known_for_tests().await;
        let (one, two) = ("!one:example.org", "!two:example.org");
        assert!(
            search
                .apply(
                    vec![
                        said("$1", one, "zqxtarget"),
                        said("$2", one, "zqxtarget"),
                        said("$3", two, "zqxtarget"),
                    ],
                    Vec::new(),
                    None,
                    Vec::new(),
                    search.seen(),
                    None,
                )
                .await
        );
        let memory = MemoryTargets::new(search.revision.clone());
        let before = search.revision.narrowings();
        memory.record(one, &["$1".to_owned()]).await.unwrap();
        memory.record(two, &["$3".to_owned()]).await.unwrap();
        memory.invalidate_now(two);
        assert!(search.revision.narrowings() > before);
        let pending = memory.pending_rooms().unwrap();
        assert!(pending.contains(one) && pending.contains(two));
        // The real store is swapped for this one.
        let search = Arc::new(SearchIndex {
            targets: Arc::new(memory),
            ..Arc::try_unwrap(search).ok().expect("one owner")
        });
        assert!(search.drain_targets().await);
        assert!(search.targets.pending_rooms().unwrap().is_empty());
        assert_eq!(count_of(&search, &[one], "zqxtarget").await, 1);
        assert_eq!(count_of(&search, &[two], "zqxtarget").await, 0);
        // Nothing is applied twice: what came after stays.
        assert!(
            search
                .apply(
                    vec![said("$4", two, "zqxtarget")],
                    Vec::new(),
                    None,
                    Vec::new(),
                    search.seen(),
                    None,
                )
                .await
        );
        assert!(search.drain_targets().await);
        assert_eq!(count_of(&search, &[two], "zqxtarget").await, 1);
        search.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn journaled_deletion_replaces_the_event_cache_copy() {
        use matrix_sdk::{
            deserialized_responses::TimelineEvent,
            ruma::{event_id, room_id},
            sync::{JoinedRoomUpdate, RoomUpdates},
        };
        use serde_json::json;

        let room_id = room_id!("!hall:example.org");
        let event_id = event_id!("$deleted");
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": room_id })))
        })
        .await;
        active.client.join_room_by_id(room_id).await.unwrap();
        active.search.known_for_tests().await;
        let cache = active.client.event_cache().unwrap();
        let (room_cache, _handle) = cache.room(room_id).await.unwrap();
        let mut joined = JoinedRoomUpdate::default();
        let message = json!({
            "type": "m.room.message", "event_id": event_id, "sender": "@other:example.org",
            "origin_server_ts": 1, "content": { "msgtype": "m.text", "body": "deleted text" },
        });
        joined.timeline.events = vec![TimelineEvent::from_plaintext(
            Raw::from_json_string(message.to_string()).unwrap(),
        )];
        let mut updates = RoomUpdates::default();
        updates.joined.insert(room_id.to_owned(), joined);
        cache.handle_room_updates(updates).await.unwrap();
        assert!(
            room_cache
                .find_event(event_id)
                .await
                .unwrap()
                .unwrap()
                .raw()
                .json()
                .get()
                .contains("deleted text")
        );

        active
            .search_deleted_seen(room_id.as_str(), [event_id.to_string()])
            .await;
        assert!(active.search.drain_targets().await);
        let cached = room_cache.find_event(event_id).await.unwrap().unwrap();
        assert!(cached.raw().deserialize().unwrap().is_redacted());
        assert!(!cached.raw().json().get().contains("deleted text"));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The custom emoji offered are those reacted with in the rooms
    /// searched, never a name used only in another room the account is in.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn custom_emoji_come_from_the_rooms_searched() {
        use dirac_index::model::Reaction;
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        const SIDE: &str = "!side:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            (received.method == "POST" && received.path.contains("/join")).then(|| {
                let room = if received.path.contains("hall") {
                    HALL
                } else {
                    SIDE
                };
                (200, json!({ "room_id": room }))
            })
        })
        .await;
        for room in [HALL, SIDE] {
            active
                .client
                .join_room_by_id(&RoomId::parse(room).unwrap())
                .await
                .expect("joined");
        }
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let reacted = |id: &str, room: &str, target: &str, shortcode: &str| {
            Change::Reaction(Reaction {
                event_id: id.to_owned(),
                room_id: room.to_owned(),
                target: target.to_owned(),
                sender: "@reactor:example.org".to_owned(),
                ts: 3,
                key: "mxc://example.org/party".to_owned(),
                shortcode: Some(shortcode.to_owned()),
            })
        };
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![
                        said("$hall", HALL, "zqxemoji"),
                        said("$side", SIDE, "zqxemoji"),
                        reacted("$r1", HALL, "$hall", "partyhall"),
                        reacted("$r2", SIDE, "$side", "partyside"),
                    ],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None,
                )
                .await
        );
        let names = |rooms: &[&str]| {
            let active = &active;
            let rooms: Vec<String> = rooms.iter().map(|room| (*room).to_owned()).collect();
            async move {
                let mut names: Vec<String> = active
                    .search_emoji(EmojiParams {
                        rooms,
                        query: "party".to_owned(),
                        limit: 12,
                    })
                    .await
                    .unwrap()
                    .items
                    .into_iter()
                    .map(|alias| alias.shortcode)
                    .collect();
                names.sort();
                names
            }
        };
        assert_eq!(names(&[HALL]).await, ["partyhall"]);
        assert_eq!(names(&[HALL, SIDE]).await, ["partyhall", "partyside"]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A read is answered for what it may show when it ends: a room left or
    /// withheld is left out, and what narrowed while it ran makes it read
    /// again, up to a point.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_read_answers_only_for_what_it_may_show_when_it_ends() {
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        const OUT: &str = "!out:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![said("$in", HALL, "zqxgate"), said("$out", OUT, "zqxgate")],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None,
                )
                .await
        );
        let rooms = vec![HALL.to_owned(), OUT.to_owned()];
        let count = || async {
            active
                .search_count(SearchFilter {
                    rooms: rooms.clone(),
                    terms: "zqxgate".to_owned(),
                    ..SearchFilter::default()
                })
                .await
                .unwrap()
        };
        // A room the account is not in is never read.
        let first = count().await;
        assert_eq!(first.count, 1);
        assert_eq!(first.stamp.session, active.search.session);
        // A redaction of its own waiting withholds the room, and the stamp
        // moves on.
        active
            .search_redaction_queued("txn", HALL, "$elsewhere")
            .await
            .unwrap();
        let withheld = count().await;
        assert_eq!(withheld.count, 0);
        assert!(withheld.stamp.revision > first.stamp.revision);
        active.search_redaction_dropped("txn").await;
        // What narrows while a read runs makes it read again...
        let tries = std::sync::atomic::AtomicUsize::new(0);
        let (scope, _) = active
            .gate(&rooms, |scope| {
                let once = tries.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0;
                let search = active.search.clone();
                async move {
                    if once {
                        search.narrowed();
                    }
                    Ok(scope)
                }
            })
            .await
            .unwrap();
        assert_eq!(scope, [HALL]);
        assert_eq!(tries.load(std::sync::atomic::Ordering::SeqCst), 2);
        // ...and past a few tries it answers busy.
        let busy = active
            .gate(&rooms, |scope| {
                let search = active.search.clone();
                async move {
                    search.narrowed();
                    Ok(scope)
                }
            })
            .await;
        assert!(busy.unwrap_err().message.contains("busy"));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The events core fetches itself bring their redaction targets into
    /// the SDK's store before anything is answered: a single event that
    /// comes redacted; and, for a time in a room, the event found, which
    /// became redacted since it was first looked up, and, around it, an
    /// event whose bundled edit was redacted, though the answer is the
    /// next event and is found early. A later run reads them back from the
    /// store, and no fetch leaves its intent behind.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_events_fetched_here_keep_their_targets_for_a_later_run() {
        use dirac_protocol::{rooms::EventAtParams, timeline::EventParams};
        use matrix_sdk::ruma::RoomId;
        use matrix_sdk_base::store::redaction_targets::{
            RedactionTargetKind, RedactionTargetsRequest,
        };
        use serde_json::{Value, json};

        const HALL: &str = "!hall:example.org";
        let redacted = |id: &str| {
            json!({
                "type": "m.room.message", "event_id": id, "room_id": HALL,
                "sender": "@other:example.org", "origin_server_ts": 5, "content": {},
                "unsigned": { "redacted_because": {
                    "type": "m.room.redaction", "event_id": format!("{id}-redaction"),
                    "sender": "@other:example.org", "origin_server_ts": 6,
                    "redacts": id, "content": {},
                } },
            })
        };
        let said = |id: &str, extra: Value| {
            let mut event = json!({
                "type": "m.room.message", "event_id": id, "room_id": HALL,
                "sender": "@other:example.org", "origin_server_ts": 4,
                "content": { "msgtype": "m.text", "body": "words" },
            });
            if !extra.is_null() {
                event["unsigned"] = extra;
            }
            event
        };
        let reaction = json!({
            "type": "m.reaction", "event_id": "$found", "room_id": HALL,
            "sender": "@other:example.org", "origin_server_ts": 5,
            "content": { "m.relates_to": {
                "rel_type": "m.annotation", "event_id": "$before", "key": "👍",
            } },
        });
        let context = json!({
            "event": redacted("$found"),
            "events_before": [said("$before", json!({ "m.relations": {
                "m.replace": redacted("$edit"),
            } }))],
            "events_after": [said("$next", Value::Null)],
            "start": "s0", "end": "e0", "state": [],
        });
        let single = redacted("$single");
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.contains("timestamp_to_event") {
                Some((200, json!({ "event_id": "$found", "origin_server_ts": 5 })))
            } else if path.contains("/context/") {
                Some((200, context.clone()))
            } else if path.contains("/event/") && path.contains("single") {
                Some((200, single.clone()))
            } else if path.contains("/event/") {
                Some((200, reaction.clone()))
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;

        let raw = active
            .event_raw(EventParams {
                room_id: HALL.to_owned(),
                event_id: "$single".to_owned(),
                fresh: false,
            })
            .await
            .unwrap();
        assert!(raw["unsigned"]["redacted_because"].is_object());
        let at = active
            .event_at(EventAtParams {
                room_id: HALL.to_owned(),
                ts: 5,
                rows: None,
            })
            .await
            .unwrap();
        assert_eq!(at.event_id, "$next");

        // As a later run reads the store: an intent left would invalidate
        // the room, and only events are expected.
        let store = active.client.state_store();
        store
            .redaction_targets(RedactionTargetsRequest::Load {
                incarnation: "a later run".to_owned(),
            })
            .await
            .unwrap();
        let kept: HashSet<String> = active
            .client
            .redaction_targets()
            .read(1_000)
            .await
            .unwrap()
            .into_iter()
            .map(|target| match target.kind {
                RedactionTargetKind::Event(id) => id.to_string(),
                other => panic!("an intent was left behind: {other:?}"),
            })
            .collect();
        // Each is kept, or was applied already, which the drainer does only
        // with what was kept.
        for id in ["$single", "$found", "$edit"] {
            let applied = active
                .search_known_redacted(HALL, vec![id.to_owned()])
                .await
                .is_some_and(|known| known.contains(id));
            assert!(kept.contains(id) || applied, "{id} was not kept: {kept:?}");
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A read under way when the session is lost for good is not shown:
    /// the stamp of what is shown moves on at once, and the read, once it
    /// ends, is answered busy or under the new stamp, never the old one.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_read_under_way_when_the_session_is_lost_is_not_shown() {
        use std::sync::atomic::{AtomicBool, Ordering};

        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let lost = Arc::new(AtomicBool::new(false));
        let losing = lost.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            if received.method == "POST" && received.path.contains("/join") {
                return Some((200, json!({ "room_id": HALL })));
            }
            (received.path.ends_with("/account/whoami") && losing.load(Ordering::SeqCst)).then(
                || {
                    (
                        401,
                        json!({
                            "errcode": "M_UNKNOWN_TOKEN",
                            "error": "gone",
                            "soft_logout": false,
                        }),
                    )
                },
            )
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![said("$1", HALL, "zqxtoken")],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None,
                )
                .await
        );
        let rooms = vec![HALL.to_owned()];
        let shown = active
            .search_count(SearchFilter {
                rooms: rooms.clone(),
                terms: "zqxtoken".to_owned(),
                ..SearchFilter::default()
            })
            .await
            .unwrap();
        assert_eq!(shown.count, 1);
        // A read that waits until it is let go.
        let release = Arc::new(tokio::sync::Semaphore::new(0));
        let reading = {
            let active = active.clone();
            let release = release.clone();
            let rooms = rooms.clone();
            tokio::spawn(async move {
                active
                    .gate(&rooms, |scope| {
                        let release = release.clone();
                        async move {
                            release.acquire().await.unwrap().forget();
                            Ok(scope)
                        }
                    })
                    .await
            })
        };
        lost.store(true, Ordering::SeqCst);
        assert!(active.client.whoami().await.is_err());
        let mut state = active.search_index_state_for_tests().await;
        for _ in 0..200 {
            if state.stamp.revision > shown.stamp.revision {
                break;
            }
            sleep(Duration::from_millis(25)).await;
            state = active.search_index_state_for_tests().await;
        }
        assert!(
            state.stamp.revision > shown.stamp.revision,
            "what is shown was not told to go"
        );
        release.add_permits(GATE_TRIES);
        match reading.await.unwrap() {
            Ok((_, stamp)) => assert_ne!(stamp, shown.stamp, "the late read came back as shown"),
            Err(error) => assert!(error.message.contains("busy"), "{error:?}"),
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `room.forget`: refused for a room the account is in; for one it left,
    /// what the index has of it goes before the homeserver is asked, and a
    /// forget the homeserver did not confirm is asked again at the start.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_forget_deletes_first_and_is_asked_again_until_confirmed() {
        use std::sync::atomic::{AtomicBool, Ordering};

        use dirac_protocol::rooms::RoomParams;
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let confirm = Arc::new(AtomicBool::new(false));
        let confirming = confirm.clone();
        let forgets = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let asked = forgets.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method != "POST" {
                return None;
            }
            if path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.ends_with("/leave") {
                Some((200, json!({})))
            } else if path.ends_with("/forget") {
                asked.fetch_add(1, Ordering::SeqCst);
                Some(if confirming.load(Ordering::SeqCst) {
                    (200, json!({}))
                } else {
                    // An answer the client does not retry by itself.
                    (403, json!({ "errcode": "M_FORBIDDEN", "error": "not now" }))
                })
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let before_forget = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![said("$1", HALL, "zqxforget")],
                    Vec::new(),
                    None,
                    Vec::new(),
                    before_forget,
                    None,
                )
                .await
        );
        let params = || RoomParams {
            room_id: HALL.to_owned(),
        };
        // A room this device does not know says nothing of the account's
        // membership: nothing is deleted, nothing recorded, nothing asked.
        assert!(
            active
                .forget(RoomParams {
                    room_id: "!nowhere:example.org".to_owned(),
                })
                .await
                .is_err()
        );
        assert!(active.search_forgets_waiting().await.unwrap().is_empty());
        assert_eq!(forgets.load(Ordering::SeqCst), 0);
        assert!(active.forget(params()).await.is_err());
        assert_eq!(count_of(&active.search, &[HALL], "zqxforget").await, 1);
        room.leave().await.expect("left");
        let revision = active.search.revision();
        // The homeserver fails: the room's text went first, and the forget
        // waits, recorded.
        assert!(active.forget(params()).await.is_err());
        assert_eq!(count_of(&active.search, &[HALL], "zqxforget").await, 0);
        assert_eq!(active.search_forgets_waiting().await.unwrap(), [HALL]);
        assert!(active.search.revision() > revision);
        // What was read before it never comes back.
        active
            .search
            .apply(
                vec![said("$2", HALL, "zqxforget")],
                Vec::new(),
                None,
                Vec::new(),
                before_forget,
                None,
            )
            .await;
        assert_eq!(count_of(&active.search, &[HALL], "zqxforget").await, 0);
        // Asked again, as at the next start.
        confirm.store(true, Ordering::SeqCst);
        active.forget_again().await.unwrap();
        assert!(active.search_forgets_waiting().await.unwrap().is_empty());
        assert!(
            active
                .client
                .get_room(&RoomId::parse(HALL).unwrap())
                .is_none()
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A forget waiting to be asked again is left for the next start once
    /// the account stopped: nothing is asked or written after that.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_waiting_forget_is_not_asked_again_after_the_account_stopped() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        use dirac_protocol::rooms::RoomParams;
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let confirm = Arc::new(AtomicBool::new(false));
        let confirming = confirm.clone();
        let forgets = Arc::new(AtomicUsize::new(0));
        let asked = forgets.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method != "POST" {
                return None;
            }
            if path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.ends_with("/leave") {
                Some((200, json!({})))
            } else if path.ends_with("/forget") {
                asked.fetch_add(1, Ordering::SeqCst);
                Some(if confirming.load(Ordering::SeqCst) {
                    (200, json!({}))
                } else {
                    (403, json!({ "errcode": "M_FORBIDDEN", "error": "not now" }))
                })
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        room.leave().await.expect("left");
        let params = RoomParams {
            room_id: HALL.to_owned(),
        };
        assert!(active.forget(params).await.is_err());
        assert_eq!(active.search_forgets_waiting().await.unwrap(), [HALL]);
        assert_eq!(forgets.load(Ordering::SeqCst), 1);
        active.stop_tasks_and_writes().await;
        confirm.store(true, Ordering::SeqCst);
        active.forget_again().await.unwrap();
        assert_eq!(
            forgets.load(Ordering::SeqCst),
            1,
            "nothing asked after the stop"
        );
        assert_eq!(active.search_forgets_waiting().await.unwrap(), [HALL]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An index whose thread could not be started is failed, not absent: a
    /// forget of a room the account left is refused before the homeserver
    /// is asked, and the index's file, which may hold the room's text, is
    /// left as it is.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_forget_is_refused_while_the_index_thread_cannot_start() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use dirac_protocol::rooms::RoomParams;
        use matrix_sdk::ruma::RoomId;
        use serde_json::json;

        const HALL: &str = "!hall:example.org";
        let forgets = Arc::new(AtomicUsize::new(0));
        let asked = forgets.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.as_str();
            if received.method != "POST" {
                return None;
            }
            if path.contains("/join") {
                Some((200, json!({ "room_id": HALL })))
            } else if path.ends_with("/leave") {
                Some((200, json!({})))
            } else if path.ends_with("/forget") {
                asked.fetch_add(1, Ordering::SeqCst);
                Some((200, json!({})))
            } else {
                None
            }
        })
        .await;
        let room = active
            .client
            .join_room_by_id(&RoomId::parse(HALL).unwrap())
            .await
            .expect("joined");
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(
                    vec![said("$1", HALL, "zqxthread")],
                    Vec::new(),
                    None,
                    Vec::new(),
                    seen,
                    None,
                )
                .await
        );
        room.leave().await.expect("left");
        let Transport::Thread { path, .. } = &active.search.transport else {
            panic!("not an index of its own");
        };
        let path = path.clone();
        FAIL_SPAWN.lock().unwrap().push(path.clone());
        active.search.start_again_for_tests().await;
        FAIL_SPAWN
            .lock()
            .unwrap()
            .retain(|failing| *failing != path);
        let before = std::fs::read(&path).expect("the index's file");
        assert!(matches!(
            active.search.run(Op::State).await,
            Err(IndexError::Unavailable(IndexUnavailable::Failed))
        ));
        let refused = active
            .forget(RoomParams {
                room_id: HALL.to_owned(),
            })
            .await;
        assert!(refused.is_err(), "a forget went on without the index");
        assert_eq!(
            forgets.load(Ordering::SeqCst),
            0,
            "the homeserver was asked"
        );
        assert_eq!(std::fs::read(&path).expect("the index's file"), before);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The state tells an index that could not be started, which is kept
    /// and opens at the next start, from one whose file cannot be read,
    /// which stays so until it is reset.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_state_tells_an_index_not_started_from_one_that_cannot_be_read() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let Transport::Thread { path, .. } = &active.search.transport else {
            panic!("not an index of its own");
        };
        let path = path.clone();
        let stop = || async {
            FAIL_SPAWN.lock().unwrap().push(path.clone());
            active.search.start_again_for_tests().await;
            FAIL_SPAWN
                .lock()
                .unwrap()
                .retain(|failing| *failing != path);
        };

        // Its thread does not start: nothing was read, and nothing changed.
        stop().await;
        let kept = std::fs::read(&path).expect("the index's file");
        let state = active.search_index_state_for_tests().await;
        assert_eq!(state.unavailable, Some(IndexUnavailable::Failed));
        assert_eq!(std::fs::read(&path).expect("the index's file"), kept);
        // The next start opens it as it was.
        active.search.start_again_for_tests().await;
        let state = active.search_index_state_for_tests().await;
        assert_eq!(state.unavailable, None, "{state:?}");
        assert!(state.enabled && state.settled, "{state:?}");

        // Its file overwritten: it cannot be read, whenever it is asked,
        // and is left as it is.
        stop().await;
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut journal = path.as_os_str().to_owned();
            journal.push(suffix);
            let _ = std::fs::remove_file(journal);
        }
        let garbage = b"not an index at all ".repeat(400);
        std::fs::write(&path, &garbage).unwrap();
        active.search.start_again_for_tests().await;
        for _ in 0..2 {
            let state = active.search_index_state_for_tests().await;
            assert_eq!(state.unavailable, Some(IndexUnavailable::Unreadable));
        }
        assert_eq!(std::fs::read(&path).expect("the index's file"), garbage);
        let error = BackendError::from(IndexError::Unavailable(IndexUnavailable::Unreadable));
        assert!(
            error.message.contains("cannot be read"),
            "{}",
            error.message
        );
        // The user resets it: a new one opens, with the choice made before.
        active
            .search_reset(ResetIndexParams { keep_picks: true })
            .await
            .unwrap();
        // Busy or opening for a moment after the reset, as the state says
        // by itself; never unreadable or failed again.
        let mut state = active.search_index_state_for_tests().await;
        for _ in 0..50 {
            if !matches!(
                state.unavailable,
                Some(IndexUnavailable::Busy | IndexUnavailable::Opening)
            ) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            state = active.search_index_state_for_tests().await;
        }
        assert_eq!(state.unavailable, None, "{state:?}");
        assert!(state.enabled && state.settled, "{state:?}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A read of the index's state that passed its check before the user
    /// turned indexing off, and publishes only after that choice did,
    /// never puts the old choice back: an index then made again takes the
    /// user's.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_state_read_begun_before_an_opt_out_never_publishes_the_old_choice() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        active.search.known_for_tests().await;
        active
            .search_set_indexing(SetIndexingParams {
                enabled: true,
                only_if_unset: false,
            })
            .await
            .unwrap();
        let (reached, resume) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *active.search.state_between.lock().unwrap() = Some((reached.clone(), resume.clone()));
        let reader = {
            let active = active.clone();
            tokio::spawn(async move { active.search.load().await })
        };
        reached.notified().await;
        let opt_out = {
            let active = active.clone();
            tokio::spawn(async move {
                active
                    .search_set_indexing(SetIndexingParams {
                        enabled: false,
                        only_if_unset: false,
                    })
                    .await
            })
        };
        // The opt-out is written to the index meanwhile.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(Reply::State(state)) = active.search.run(Op::State).await
                && !state.enabled
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "the opt-out was not written"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        resume.notify_one();
        reader.await.unwrap();
        opt_out.await.unwrap().unwrap();
        assert!(!active.search.is_enabled(), "the old choice was published");

        // The index cannot be read and is made again: with the opt-out.
        let Transport::Thread { path, .. } = &active.search.transport else {
            panic!("not an index of its own");
        };
        let path = path.clone();
        FAIL_SPAWN.lock().unwrap().push(path.clone());
        active.search.start_again_for_tests().await;
        FAIL_SPAWN
            .lock()
            .unwrap()
            .retain(|failing| *failing != path);
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut journal = path.as_os_str().to_owned();
            journal.push(suffix);
            let _ = std::fs::remove_file(journal);
        }
        std::fs::write(&path, b"not an index at all ".repeat(400)).unwrap();
        active.search.start_again_for_tests().await;
        active
            .search_reset(ResetIndexParams { keep_picks: true })
            .await
            .unwrap();
        let mut state = active.search_index_state_for_tests().await;
        for _ in 0..50 {
            if !matches!(
                state.unavailable,
                Some(IndexUnavailable::Busy | IndexUnavailable::Opening)
            ) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            state = active.search_index_state_for_tests().await;
        }
        assert_eq!(state.unavailable, None, "{state:?}");
        assert!(state.settled && !state.enabled, "{state:?}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The status list can be shown during a history page's redaction check.
    /// The count of withheld rooms still tells consumers about search reads.
    #[test]
    fn index_status_keeps_withheld_rooms_and_survives_an_unavailable_read() {
        let room = |room_id: &str| dirac_protocol::search::IndexedRoom {
            room_id: room_id.to_owned(),
            messages: 1,
            picked: true,
            history: dirac_protocol::search::HistoryState::Fetching,
            oldest: None,
            newest: None,
            waiting_for_keys: 0,
            error: None,
            missing: 0,
            progress: Default::default(),
        };
        let state = || IndexState {
            enabled: true,
            settled: true,
            rooms: vec![room("!a:x"), room("!b:x"), room("!left:x")],
            ..IndexState::default()
        };
        let joined = |room_id: &str| room_id != "!left:x";
        let unknown = shown_state(state(), None, None, joined);
        assert!(unknown.rooms.is_empty());
        assert!(!unknown.rooms_known);
        assert_eq!(unknown.unavailable, Some(IndexUnavailable::Opening));
        let known = shown_state(
            state(),
            Some(&unknown),
            Some(Pending {
                rooms: HashSet::from(["!b:x".to_owned()]),
                everything: false,
            }),
            joined,
        );
        assert!(known.rooms_known);
        assert_eq!(known.unavailable, None);
        assert_eq!(known.withheld, 1);
        assert_eq!(known.rooms, vec![room("!a:x"), room("!b:x")]);

        let busy = shown_state(
            IndexState {
                unavailable: Some(IndexUnavailable::Busy),
                ..IndexState::default()
            },
            Some(&known),
            Some(Pending::default()),
            |room_id| room_id == "!b:x",
        );
        assert!(busy.rooms_known);
        assert_eq!(busy.unavailable, Some(IndexUnavailable::Busy));
        assert_eq!(busy.rooms, vec![room("!b:x")]);

        let failed = shown_state(
            IndexState {
                unavailable: Some(IndexUnavailable::Failed),
                ..IndexState::default()
            },
            Some(&known),
            Some(Pending::default()),
            joined,
        );
        assert!(!failed.rooms_known);
        assert!(failed.rooms.is_empty());

        let removed = shown_state(
            IndexState::default(),
            Some(&busy),
            Some(Pending::default()),
            joined,
        );
        assert!(removed.rooms_known);
        assert!(removed.rooms.is_empty());
        let opening = shown_state(state(), Some(&removed), None, joined);
        assert!(opening.rooms_known);
        assert!(opening.rooms.is_empty());
        assert_eq!(opening.unavailable, Some(IndexUnavailable::Opening));
    }

    /// Removals an earlier version kept and the index had not taken: the
    /// index is made again, keeping its picks, once.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn removals_an_earlier_version_left_waiting_reset_the_index_once() {
        let dir = std::env::temp_dir().join(format!("dirac-old-book-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let client = stored_client(&dir.join("state")).await;
        client
            .state_store()
            .set_custom_value(
                b"dirac.search.book",
                br#"{"generation":3,"waiting":[{"removal":{"redaction":{"room_id":"!a:x","event_id":"$1"}},"ready":true}]}"#.to_vec(),
            )
            .await
            .unwrap();
        let host: Arc<dyn Host> = Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        let search = SearchIndex::open(
            &host,
            &host.store_location("slot", crate::host::Stores::Legacy),
            "@me:example.org DEVICE".to_owned(),
            false,
            Some(client.clone()),
        );
        search.change(Op::SetEnabled(true)).await.unwrap();
        search
            .change(Op::Pick {
                room_id: "!a:x".to_owned(),
                picked: true,
            })
            .await
            .unwrap();
        let seen = search.seen();
        search
            .apply(
                vec![said("$9", "!a:x", "zqxold")],
                Vec::new(),
                None,
                Vec::new(),
                seen,
                None,
            )
            .await;
        search.settle_old_removals().await;
        assert_eq!(count_of(&search, &["!a:x"], "zqxold").await, 0);
        assert!(
            matches!(search.run(Op::Picked).await, Ok(Reply::Rooms(rooms)) if rooms == ["!a:x"])
        );
        assert!(
            client
                .state_store()
                .get_custom_value(b"dirac.search.book")
                .await
                .unwrap()
                .is_none()
        );
        // Once: what is written after it stays.
        let seen = search.seen();
        search
            .apply(
                vec![said("$10", "!a:x", "zqxold")],
                Vec::new(),
                None,
                Vec::new(),
                seen,
                None,
            )
            .await;
        search.settle_old_removals().await;
        assert_eq!(count_of(&search, &["!a:x"], "zqxold").await, 1);
        search.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The targets outlast the run, in their order, and under the same
    /// name; nothing is readable before the store and the send queue told
    /// what waits.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn targets_outlast_the_run_and_nothing_is_read_before_they_are_known() {
        let dir = std::env::temp_dir().join(format!("dirac-targets-kept-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let client = stored_client(&dir.join("state")).await;
        let ids = |list: &[&str]| list.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();
        let first = SdkTargets::new(Arc::new(Revision::new()), client.clone());
        // Counted before the store was read: kept, after what it holds.
        first.record("!a:x", &ids(&["$early"])).await.unwrap();
        assert!(first.pending_rooms().is_none());
        first.load().await.unwrap();
        assert!(first.pending_rooms().is_none());
        first.queue_known().await.unwrap();
        first.record("!b:x", &ids(&["$1", "$2"])).await.unwrap();
        let read = first.read(10).await.unwrap();
        assert_eq!(read.len(), 3);
        assert_eq!(read[0].what, What::Event("$early".to_owned()));
        first.acknowledge(read[0].seq).await.unwrap();
        let source = first.source();
        drop(first);

        let second = SdkTargets::new(Arc::new(Revision::new()), client.clone());
        second.load().await.unwrap();
        assert!(second.pending_rooms().is_none());
        second.queue_known().await.unwrap();
        assert_eq!(
            second.pending_rooms().unwrap().rooms,
            HashSet::from(["!b:x".to_owned()])
        );
        assert_eq!(second.source(), source);
        let again = second.read(10).await.unwrap();
        assert_eq!(again, read[1..].to_vec());
        second.record("!c:x", &ids(&["$3"])).await.unwrap();
        let after = second.read(10).await.unwrap();
        assert!(after[2].seq > read[2].seq);
        second.acknowledge(after[2].seq).await.unwrap();
        assert!(second.pending_rooms().unwrap().is_empty());
        drop(second);

        let third = SdkTargets::new(Arc::new(Revision::new()), client);
        third.load().await.unwrap();
        third.queue_known().await.unwrap();
        assert!(third.read(10).await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A target record that could not be read leaves an invalidation: of
    /// its room where the room can be read, of the whole index otherwise
    /// (the stores' `Read`, tested in the SDK). Applied, and the app
    /// stopped before it was acknowledged: at the next start the scope it
    /// names is still withheld, the replay finishes the scrub without
    /// deleting what was indexed again since, and the picks and what the
    /// index knows redacted are kept throughout.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn an_unreadable_target_is_repaired_once_even_across_a_stop() {
        for anonymous in [false, true] {
            repaired_across_a_stop(anonymous).await;
        }
    }

    #[cfg(not(target_family = "wasm"))]
    async fn repaired_across_a_stop(anonymous: bool) {
        use std::collections::BTreeSet;

        use matrix_sdk::ruma::OwnedRoomId;
        use matrix_sdk_base::store::redaction_targets::RedactionTargetsWrite;

        let dir =
            std::env::temp_dir().join(format!("dirac-repair-{anonymous}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let host: Arc<dyn Host> = Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        let location = host.store_location("slot", crate::host::Stores::Legacy);
        let owner = "@me:example.org DEVICE".to_owned();
        let (a, b) = ("!a:x", "!b:x");
        let open = |client| SearchIndex::open(&host, &location, owner.clone(), false, Some(client));

        let client = stored_client(&dir.join("state")).await;
        let search = open(client.clone());
        search.known_for_tests().await;
        search.change(Op::SetEnabled(true)).await.unwrap();
        for room_id in [a, b] {
            search
                .change(Op::Pick {
                    room_id: room_id.to_owned(),
                    picked: true,
                })
                .await
                .unwrap();
        }
        assert!(
            search
                .apply(
                    vec![
                        said("$a1", a, "zqxbefore"),
                        said("$b1", b, "zqxbefore"),
                        said("$gone", a, "zqxgone"),
                    ],
                    Vec::new(),
                    None,
                    Vec::new(),
                    search.seen(),
                    None,
                )
                .await
        );
        assert_eq!(count_of(&search, &[b], "zqxbefore").await, 1, "indexed");
        // What the index knows redacted.
        search
            .change(Op::Remove {
                changes: vec![Change::Redaction {
                    room_id: a.to_owned(),
                    event_id: "$gone".to_owned(),
                }],
            })
            .await
            .unwrap();
        // What a record that cannot be read leaves.
        let mut write = RedactionTargetsWrite::default();
        if anonymous {
            write.everything = true;
        } else {
            write.rooms = BTreeSet::from([OwnedRoomId::try_from(a).unwrap()]);
        }
        client.redaction_targets().record(write).await.unwrap();
        // Applied, and the app stops before it is acknowledged.
        let first = search.targets.read(10).await.unwrap();
        let marker = first.last().expect("the invalidation").clone();
        let op = if anonymous {
            assert_eq!(marker.what, What::Everything);
            Op::Repair {
                source: search.targets.source(),
                seq: marker.seq,
            }
        } else {
            assert_eq!(marker.what, What::Room);
            Op::Invalidate {
                room_id: a.to_owned(),
                source: search.targets.source(),
                seq: marker.seq,
            }
        };
        search.change(op).await.unwrap();
        assert_eq!(
            count_of(&search, &[b], "zqxbefore").await,
            u64::from(!anonymous),
            "applied"
        );
        search.close().await;
        drop((search, client));

        // The next start.
        let client = stored_client(&dir.join("state")).await;
        let search = open(client.clone());
        search.known_for_tests().await;
        search.load().await;
        let pending = search.targets.pending_rooms().expect("known");
        assert_eq!(
            count_of(&search, &[b], "zqxbefore").await,
            u64::from(!anonymous),
            "started again"
        );
        assert!(pending.contains(a), "the room was shown before its repair");
        assert_eq!(pending.contains(b), anonymous, "{pending:?}");
        // Indexed again since: kept by the replay.
        assert!(
            search
                .apply(
                    vec![said("$a2", a, "zqxagain")],
                    Vec::new(),
                    None,
                    Vec::new(),
                    search.seen(),
                    None,
                )
                .await
        );
        assert_eq!(
            count_of(&search, &[a], "zqxagain").await,
            1,
            "indexed again"
        );
        assert!(search.drain_targets().await);
        assert!(search.targets.pending_rooms().unwrap().is_empty());
        assert_eq!(count_of(&search, &[a], "zqxbefore").await, 0);
        assert_eq!(
            count_of(&search, &[b], "zqxbefore").await,
            u64::from(!anonymous)
        );
        assert_eq!(count_of(&search, &[a], "zqxagain").await, 1);
        match search
            .run(Op::Redacted {
                room_id: a.to_owned(),
                event_ids: vec!["$gone".to_owned()],
            })
            .await
        {
            Ok(Reply::Strings(known)) => assert_eq!(known, ["$gone"]),
            other => panic!("{other:?}"),
        }
        match search.run(Op::State).await {
            Ok(Reply::State(state)) => {
                for room_id in [a, b] {
                    assert!(
                        state
                            .rooms
                            .iter()
                            .any(|room| room.room_id == room_id && room.picked),
                        "{room_id} lost its pick"
                    );
                }
            }
            other => panic!("{other:?}"),
        }
        search.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An upgrade from the version that kept its targets as custom values,
    /// whose room invalidations the index applied up to number 100: the
    /// SDK's table numbers its own from 1 again, and its invalidation of
    /// the same room is applied, not passed as applied.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn an_upgrade_applies_the_new_tables_invalidation_of_an_old_room() {
        use std::collections::BTreeSet;

        use matrix_sdk::ruma::OwnedRoomId;
        use matrix_sdk_base::store::redaction_targets::RedactionTargetsWrite;

        let dir = std::env::temp_dir().join(format!("dirac-upgrade-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let host: Arc<dyn Host> = Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        let location = host.store_location("slot", crate::host::Stores::Legacy);
        let a = "!a:x";
        let client = stored_client(&dir.join("state")).await;
        // The earlier version's record of its places.
        client
            .state_store()
            .set_custom_value(
                b"dirac.search.targets",
                serde_json::to_vec(
                    &serde_json::json!({ "source": "state-old", "first": 101, "next": 101 }),
                )
                .unwrap(),
            )
            .await
            .unwrap();
        let search = SearchIndex::open(
            &host,
            &location,
            "@me:example.org DEVICE".to_owned(),
            false,
            Some(client.clone()),
        );
        search.known_for_tests().await;
        search.change(Op::SetEnabled(true)).await.unwrap();
        search
            .change(Op::Pick {
                room_id: a.to_owned(),
                picked: true,
            })
            .await
            .unwrap();
        // That version's invalidation of the room, number 100, was applied.
        let Reply::Count(cut) = search
            .change(Op::Invalidate {
                room_id: a.to_owned(),
                source: "state-old".to_owned(),
                seq: 100,
            })
            .await
            .unwrap()
        else {
            panic!("no cut");
        };
        search
            .cuts
            .fetch_max(cut, std::sync::atomic::Ordering::SeqCst);
        // Indexed since.
        assert!(
            search
                .apply(
                    vec![said("$a1", a, "zqxsince")],
                    Vec::new(),
                    None,
                    Vec::new(),
                    search.seen(),
                    None,
                )
                .await
        );
        assert_eq!(count_of(&search, &[a], "zqxsince").await, 1);
        // The table's first: an invalidation of the same room.
        client
            .redaction_targets()
            .record(RedactionTargetsWrite {
                rooms: BTreeSet::from([OwnedRoomId::try_from(a).unwrap()]),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(search.targets.read(10).await.unwrap()[0].seq <= 100);
        assert!(search.drain_targets().await);
        assert!(search.targets.pending_rooms().unwrap().is_empty());
        assert_eq!(
            count_of(&search, &[a], "zqxsince").await,
            0,
            "the room's text outlived its invalidation"
        );
        search.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A request its caller stopped waiting for, and took as failed, is not
    /// run later; and the queue is bounded.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn an_abandoned_request_is_not_run_later() {
        let dir = std::env::temp_dir().join(format!("dirac-abandoned-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let failed = Arc::new(Mutex::new(None));
        let (requests, closed) = index_thread(
            dir.join(FILE),
            "@me:example.org DEVICE".to_owned(),
            false,
            failed,
            None,
            None,
        )
        .unwrap();
        let state = || async {
            let (tx, rx) = oneshot::channel();
            requests.send((Op::State, tx)).unwrap();
            match rx.await.unwrap() {
                Ok(Reply::State(state)) => state,
                other => panic!("{other:?}"),
            }
        };
        let before = state().await;
        let (gave_up, abandoned) = oneshot::channel();
        drop(abandoned);
        requests
            .send((Op::SetEnabled(!before.enabled), gave_up))
            .unwrap();
        assert_eq!(state().await, before);
        drop(requests);
        closed.await.unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_limit_holds_every_room_s_history() {
        let limit = |wait_ms| FetchFailure {
            message: "Too many requests".to_owned(),
            wait_ms,
            limited: true,
            refused: false,
            unanswered: false,
        };
        let mut hold = Hold::default();
        assert_eq!(hold.left(1_000), None);
        // A room's page is limited: the next room's waits as long.
        hold.after(1_000, Some(&limit(Some(90_000))));
        assert_eq!(hold.left(1_000), Some(Duration::from_millis(90_000)));
        assert_eq!(hold.left(61_000), Some(Duration::from_millis(30_000)));
        assert_eq!(hold.left(91_000), None);
        // Limited again with no wait given: the back-off, longer each time.
        hold.after(91_000, Some(&limit(None)));
        assert_eq!(hold.left(91_000), Some(Duration::from_millis(60_000)));
        // Another failure is that room's alone and holds nothing more.
        let mut other = Hold::default();
        other.after(1_000, Some(&FetchFailure::from("no answer".to_owned())));
        assert_eq!(other.left(1_000), None);
        // An answer ends the run of limits.
        hold.after(151_000, None);
        hold.after(151_000, Some(&limit(None)));
        assert_eq!(hold.left(151_000), Some(Duration::from_millis(30_000)));
        // Every account of one homeserver here waits; another's does not.
        let server = "https://limits.example.org/";
        hold_after(server, 1_000, Some(&limit(Some(90_000))));
        assert_eq!(held(server, 1_000), Some(Duration::from_millis(90_000)));
        assert_eq!(held("https://other.example.org/", 1_000), None);
        hold_after(server, 91_000, None);
        assert_eq!(held(server, 91_000), None);
    }

    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn an_index_that_cannot_be_opened_says_so_and_is_kept() {
        let dir = std::env::temp_dir().join(format!("dirac-unopenable-{}", std::process::id()));
        let host: Arc<dyn Host> = Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        let owner = "@me:example.org DEVICE".to_owned();
        // A file that is not a database.
        let location = |slot| host.store_location(slot, crate::host::Stores::Legacy);
        let corrupt = std::path::PathBuf::from(location("corrupt")).join(FILE);
        std::fs::create_dir_all(corrupt.parent().unwrap()).unwrap();
        std::fs::write(&corrupt, b"not an index at all ".repeat(400)).unwrap();
        // An index a newer version of the app wrote: its schema number, in
        // the file's header, is past this one's.
        let newer = std::path::PathBuf::from(location("newer")).join(FILE);
        drop(open_owned(&newer, &owner).unwrap());
        let mut bytes = std::fs::read(&newer).unwrap();
        bytes[60..64].copy_from_slice(&999u32.to_be_bytes());
        std::fs::write(&newer, &bytes).unwrap();

        for (slot, path) in [("corrupt", &corrupt), ("newer", &newer)] {
            let before = std::fs::read(path).unwrap();
            let search = SearchIndex::open(&host, &location(slot), owner.clone(), false, None);
            for _ in 0..3 {
                let state = search.run(Op::State).await;
                assert!(state.is_err(), "{slot}: an index that cannot open answered");
            }
            // What is stored cannot be read: not the same as an index that
            // could not be started, which a restart opens.
            let why = if slot == "newer" {
                IndexUnavailable::Newer
            } else {
                IndexUnavailable::Unreadable
            };
            // The next request is told at once, without opening it again.
            match search.run(Op::NextJob { now: 0 }).await {
                Err(IndexError::Unavailable(told)) => assert_eq!(told, why, "{slot}"),
                other => panic!("{slot}: {other:?}"),
            }
            assert_eq!(search.state().await.unavailable, Some(why), "{slot}");
            // Nothing is deleted unless the user asks. (Opening it may count
            // a change in the file's header, at bytes 24 and 92.)
            let after = std::fs::read(path).unwrap();
            assert_eq!(after.len(), before.len(), "{slot} kept");
            assert_eq!(after[60..64], before[60..64], "{slot} schema kept");
            assert!(after[100..] == before[100..], "{slot} contents kept");
            // The user deletes it and makes it again (`search.reset`): it
            // opens, empty, and takes what comes.
            search.recreate().await.unwrap();
            assert!(matches!(search.run(Op::State).await, Ok(Reply::State(_))));
            assert_eq!(search.state().await.unavailable, None);
            assert!(matches!(
                search.run(Op::SetEnabled(true)).await,
                Ok(Reply::Done)
            ));
            search.close().await;
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A queue that is full makes the index busy, not failed, and the
    /// state is the index's own again as soon as requests go through.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn a_full_queue_is_busy_and_passes() {
        let dir = std::env::temp_dir().join(format!("dirac-busy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let host: Arc<dyn Host> = Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        let search = SearchIndex::open(
            &host,
            &host.store_location("busy", crate::host::Stores::Legacy),
            "@me:example.org DEVICE".to_owned(),
            false,
            None,
        );
        let before = search.state().await;
        assert_eq!(before.unavailable, None, "{before:?}");

        let Transport::Thread { requests, .. } = &search.transport else {
            panic!("not an index of its own");
        };
        // A queue that takes nothing more, with nobody behind it.
        let (full, held) = std::sync::mpsc::sync_channel::<Queued>(0);
        let working = requests.lock().unwrap().replace(full);
        assert!(matches!(
            search.run(Op::State).await,
            Err(IndexError::Unavailable(IndexUnavailable::Busy))
        ));
        assert_eq!(
            search.state().await.unavailable,
            Some(IndexUnavailable::Busy)
        );
        let error = BackendError::from(IndexError::Unavailable(IndexUnavailable::Busy));
        assert!(error.message.contains("busy"), "{}", error.message);

        // Taken again.
        *requests.lock().unwrap() = working;
        drop(held);
        assert_eq!(search.state().await, before);
        search.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn retries_back_off_up_to_an_hour() {
        assert_eq!(backoff(1), 30_000);
        assert_eq!(backoff(2), 60_000);
        assert_eq!(backoff(3), 120_000);
        assert_eq!(backoff(20), 3_600_000);
    }
}
