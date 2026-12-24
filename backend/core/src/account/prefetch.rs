//! An account's media pre-fetch: the pictures other people post are
//! fetched as they arrive through sync, thumbnails first, into the host's
//! pre-fetch store (`crate::prefetch`). New arrivals only: nothing older is
//! fetched when the feature is switched on, nor after a restart. What a
//! sync left out (a `limited` timeline) is fetched once something reads it:
//! the event cache as it fills the gap, or the search index.
//!
//! It always yields to a homeserver that shows strain, to a sync that is
//! not live, and to the network limit. Whole files also yield to media the
//! user has just asked for, for a short while (`YIELD_TO_PAGE`);
//! thumbnails never do: they are small, and what the user waits for next.

use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
    time::Duration,
};

use futures_util::{StreamExt, future::BoxFuture, stream::FuturesUnordered};
use matrix_sdk::{
    Client, EncryptionState, Room, RoomState,
    event_handler::EventHandlerHandle,
    media::{MediaFormat, MediaThumbnailSettings},
    notification_settings::RoomNotificationMode,
    ruma::{
        OwnedEventId, OwnedRoomId, OwnedUserId, RoomId, UInt, UserId,
        events::{
            AnySyncMessageLikeEvent, AnySyncTimelineEvent, SyncMessageLikeEvent,
            room::{
                EncryptedFileHash, EncryptedFileHashAlgorithm, EncryptedFileInfo, MediaSource,
                encrypted::OriginalSyncRoomEncryptedEvent,
                member::{MembershipState, SyncRoomMemberEvent},
                message::{MessageType, OriginalSyncRoomMessageEvent},
                redaction::SyncRoomRedactionEvent,
            },
            sticker::OriginalSyncStickerEvent,
        },
        media::Method,
        serde::Raw,
    },
};
use matrix_sdk_ui::sync_service::State;
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, broadcast, mpsc};

use super::{
    Active,
    prefetch_links::{
        preview_day, preview_flight_key, preview_image_plan, preview_store_key, urls_of_message,
    },
    settings::EncryptedPreviews,
};
use crate::util::in_own_task;
use crate::{
    prefetch::{
        Format, Meta, Pool, Put,
        gate::{FULL_AT_ONCE, Outcome},
        service::{Flight, Homeserver, RoomChoice, Service, Settings, flight_key, now_ms},
    },
    store_key::StoreKey,
};

/// The size the timeline asks homeserver thumbnails at (300 × 400 at a
/// pixel ratio of 2): a stored one answers any smaller `scale` request.
pub(crate) const TIMELINE_THUMBNAIL: (u32, u32) = (600, 800);
/// Public rooms with more members than this are left out unless the user
/// chose them.
pub(crate) const LARGE_PUBLIC_ROOM: u64 = 200;
/// Queued fetches kept per queue: the newest; an older one waiting behind
/// this many is no longer what the user is about to open.
const QUEUE_KEPT: usize = 500;
/// How many times one item is tried.
const ATTEMPTS: u8 = 3;
/// The largest thumbnail fetched, whatever the pool allows.
const THUMBNAIL_LIMIT: u64 = 2 * 1024 * 1024;
/// The largest `/preview_url` JSON response body accepted.
const PREVIEW_JSON_LIMIT: u64 = 256 * 1024;
/// How long whole files keep to one at a time while a request of the page
/// is under way: one
/// that takes longer is not quick to come (an avatar of a homeserver that
/// does not answer, a long video), and holding back for it would hold the
/// pre-fetch still for as long as one is open, in an app with many rooms
/// nearly always.
const YIELD_TO_PAGE: Duration = Duration::from_secs(2);

/// What a pre-fetch job fetches.
#[derive(Clone, Debug)]
enum JobKind {
    Media {
        source: MediaSource,
        /// A homeserver thumbnail of a plain file, else the file itself.
        thumbnail: Option<(u32, u32)>,
        /// What the event says the size is.
        declared: Option<u64>,
        /// An encrypted picture sent without a thumbnail: one is made here once
        /// it is stored (`prefetch::thumbnail`).
        generate: bool,
    },
    /// A homeserver `/_matrix/client/v1/media/preview_url` lookup whose answer
    /// is cached and whose `og:image` is queued next.
    Preview {
        url: String,
        day: u64,
        store_key: String,
        encrypted_room: bool,
    },
}

/// One fetch to make.
#[derive(Clone, Debug)]
struct Job {
    pool: Pool,
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
    sender: OwnedUserId,
    event_ts: u64,
    weight: u32,
    kind: JobKind,
    /// The most it may hold.
    limit: u64,
    attempts: u8,
}

impl Job {
    fn store_mxc(&self) -> &str {
        match &self.kind {
            JobKind::Media { source, .. } => match source {
                MediaSource::Plain(mxc) => mxc.as_str(),
                MediaSource::Encrypted(file) => file.url.as_str(),
            },
            JobKind::Preview { store_key, .. } => store_key.as_str(),
        }
    }

    fn format(&self) -> Format {
        match &self.kind {
            JobKind::Media {
                thumbnail: Some((width, height)),
                ..
            } => Format::Thumbnail {
                crop: false,
                width: *width,
                height: *height,
            },
            JobKind::Media {
                thumbnail: None, ..
            }
            | JobKind::Preview { .. } => Format::File,
        }
    }

    fn flight_key(&self, account: &str) -> String {
        match &self.kind {
            JobKind::Media {
                source, thumbnail, ..
            } => {
                let mxc = match source {
                    MediaSource::Plain(mxc) => mxc.as_str(),
                    MediaSource::Encrypted(file) => file.url.as_str(),
                };
                flight_key(account, mxc, thumbnail.is_some())
            }
            JobKind::Preview { store_key, .. } => preview_flight_key(account, store_key),
        }
    }

    fn preview_key(&self) -> Option<&str> {
        match &self.kind {
            JobKind::Preview { store_key, .. } => Some(store_key.as_str()),
            JobKind::Media { .. } => None,
        }
    }

    fn is_encrypted_media(&self) -> bool {
        matches!(
            &self.kind,
            JobKind::Media {
                source: MediaSource::Encrypted(_),
                ..
            }
        )
    }
}

enum Heard {
    Jobs(Vec<Job>),
    /// Of an event a sync left out: after what arrived since, and nothing
    /// that was heard or is stored already.
    Late(Vec<Job>),
    Redacted(OwnedEventId),
    Left(OwnedRoomId),
}

/// Events a sync left out, as something that is not the event cache read
/// them (the search index): `Active::left_out`.
#[derive(Clone)]
pub(super) struct LeftOut {
    pub room_id: OwnedRoomId,
    /// Newest first, decrypted where their key is here.
    pub events: Vec<Raw<AnySyncTimelineEvent>>,
}

/// How a fetch ended.
enum Fetched {
    Body(Vec<u8>),
    /// Already stored: no homeserver request was made.
    AlreadyKept,
    /// Larger than its limit: dropped.
    TooLarge,
    /// The homeserver refused this item, or it did not match its hash:
    /// dropped.
    Refused,
    /// The homeserver showed strain: tried again later.
    Strained(Outcome),
}

/// Which links may be looked up before anyone reads the message. It holds no
/// client, as `Ears`.
#[derive(Clone)]
struct LinkRules {
    service: Arc<Service>,
    account: String,
    encrypted_previews: EncryptedPreviews,
}

impl LinkRules {
    /// What a page said last holds while none is open, and a page may keep
    /// settings of its own: in an encrypted room the account's have to allow
    /// it too.
    fn allow(&self, room_id: &RoomId, sender: &UserId, encrypted_room: bool) -> bool {
        (!encrypted_room || self.encrypted_previews.are_on())
            && self.service.link_preview_allowed(
                &self.account,
                room_id.as_str(),
                sender.as_str(),
                encrypted_room,
            )
    }
}

/// Runs the pre-fetch of `active` for as long as the account runs.
pub(super) async fn prefetch_task(active: Arc<Active>, service: Arc<Service>) {
    let client = active.client.clone();
    let Some(me) = client.user_id().map(ToOwned::to_owned) else {
        return;
    };
    let account = me.to_string();
    let homeserver = service.homeserver(client.homeserver().as_str());
    let (heard, mut hearing) = mpsc::unbounded_channel();
    let links = LinkRules {
        service: service.clone(),
        account: account.clone(),
        encrypted_previews: active.settings.encrypted_previews(),
    };
    let ears = Ears {
        service: service.clone(),
        account: account.clone(),
        links: links.clone(),
        me: Some(me),
        heard,
        waiting: Arc::default(),
    };
    let _listening = Listening {
        handles: listen(&client, &ears),
        client: client.clone(),
    };
    // Sync event handlers hear only what a sync brings. What one left out
    // is read later, by the event cache or by the search index.
    let mut filled = client
        .event_cache()
        .map(|cache| cache.subscribe_to_filled_gaps());
    let mut left_out = active.left_out.subscribe();
    let mut settings = service.subscribe();
    let mut link_previews = service.watch_link_previews();
    let mut sync = active.sync.state();
    let mut reach = active.reach.subscribe();
    // Live while the sync runs and the homeserver answers it.
    let is_live = |active: &Active| {
        matches!(active.sync.state().get(), State::Running)
            && active.reach.get() == super::stall::Reach::Well
    };
    let mut live = is_live(&active);
    let mut waiting = active.media_waiting.subscribe();
    let mut held = service.watch_hold();
    let mut ignored = client.subscribe_to_ignore_user_list_changes();
    let mut thumbs: Vec<Job> = Vec::new();
    let mut full: Vec<Job> = Vec::new();
    let mut running: FuturesUnordered<BoxFuture<'static, (Job, Fetched, Flight)>> =
        FuturesUnordered::new();
    let mut gone = Gone::default();
    let mut known: Recent<OwnedEventId> = Recent::default();
    let mut queued_previews: HashSet<String> = HashSet::new();
    let mut refused_previews: Recent<String> = Recent::default();
    loop {
        let enabled = settings.borrow().enabled;
        if !enabled {
            // New arrivals only: what was waiting is not fetched later.
            thumbs.clear();
            full.clear();
            queued_previews.clear();
        }
        let pause = (|| {
            if !enabled || !live || held.borrow().is_some() {
                return Some(None);
            }
            if let Some(wait) = service.over_limit() {
                return Some(Some(wait));
            }
            homeserver.gate.lock().unwrap().wait(now_ms()).map(Some)
        })();
        // Whole files give way to what the page has just asked for, all but
        // one.
        let files_wait = waiting
            .borrow()
            .youngest()
            .and_then(|age| YIELD_TO_PAGE.checked_sub(age))
            .filter(|wait| !wait.is_zero());
        if pause.is_none() {
            start(
                &active,
                &service,
                &links,
                &homeserver,
                &mut thumbs,
                &mut full,
                &mut queued_previews,
                // At least one file always goes on.
                if files_wait.is_some() {
                    1
                } else {
                    FULL_AT_ONCE
                },
                &mut running,
            );
        }
        let timer = match (pause, files_wait) {
            (Some(Some(wait)), _) => wait,
            // Woken by what it waits for.
            (Some(None), _) => Duration::from_secs(3600),
            (None, Some(wait)) if !full.is_empty() => wait,
            (None, _) => Duration::from_secs(3600),
        };
        tokio::select! {
            heard = hearing.recv() => match heard {
                Some(Heard::Jobs(jobs)) => {
                    if settings.borrow().enabled {
                        for job in jobs {
                            known.note(job.event_id.clone());
                            // Joined again since it was left.
                            gone.rooms.forget(&job.room_id);
                            if let Some(key) = job.preview_key() {
                                if queued_previews.contains(key) || refused_previews.has(&key.to_owned()) {
                                    continue;
                                }
                                queued_previews.insert(key.to_owned());
                            }
                            let queue = if job.pool == Pool::Thumb { &mut thumbs } else { &mut full };
                            queue.push(job);
                            if queue.len() > QUEUE_KEPT {
                                let dropped = queue.remove(0);
                                if let Some(key) = dropped.preview_key() {
                                    queued_previews.remove(key);
                                }
                            }
                        }
                    }
                }
                Some(Heard::Late(jobs)) => {
                    let wanted = settings.borrow().enabled
                        && jobs.first().is_some_and(|job| {
                            !known.has(&job.event_id) && !gone.events.has(&job.event_id)
                        });
                    if wanted {
                        for job in jobs {
                            known.note(job.event_id.clone());
                            if let Some(key) = job.preview_key()
                                && (queued_previews.contains(key)
                                    || refused_previews.has(&key.to_owned()))
                            {
                                continue;
                            }
                            let (store, account) = (service.store().clone(), account.clone());
                            let (mxc, format) = (job.store_mxc().to_owned(), job.format());
                            if blocking(move || store.has(&account, &mxc, &format)).await == Some(true) {
                                continue;
                            }
                            // The end of a queue is fetched first.
                            let queue = if job.pool == Pool::Thumb { &mut thumbs } else { &mut full };
                            if queue.len() < QUEUE_KEPT {
                                if let Some(key) = job.preview_key() {
                                    queued_previews.insert(key.to_owned());
                                }
                                queue.insert(0, job);
                            }
                        }
                    }
                }
                Some(Heard::Redacted(event_id)) => {
                    thumbs.retain(|job| {
                        let keep = job.event_id != event_id;
                        if !keep && let Some(key) = job.preview_key() {
                            queued_previews.remove(key);
                        }
                        keep
                    });
                    full.retain(|job| job.event_id != event_id);
                    gone.events.note(event_id.clone());
                    let (store, account) = (service.store().clone(), account.clone());
                    blocking(move || store.remove_event(&account, event_id.as_str())).await;
                }
                Some(Heard::Left(room_id)) => {
                    thumbs.retain(|job| {
                        let keep = job.room_id != room_id;
                        if !keep && let Some(key) = job.preview_key() {
                            queued_previews.remove(key);
                        }
                        keep
                    });
                    full.retain(|job| job.room_id != room_id);
                    gone.rooms.note(room_id.clone());
                    let (store, account) = (service.store().clone(), account.clone());
                    blocking(move || store.remove_room(&account, room_id.as_str())).await;
                }
                None => break,
            },
            Some((job, fetched, flight)) = running.next(), if !running.is_empty() => {
                // What was deleted while it was fetched is not stored.
                let fetched = if gone.has(&job) { Fetched::Refused } else { fetched };
                finish(
                    &service,
                    &homeserver,
                    &links,
                    job,
                    fetched,
                    &mut thumbs,
                    &mut full,
                    &mut queued_previews,
                    &mut refused_previews,
                )
                .await;
                // A request of the page waiting for it reads the store now.
                drop(flight);
            }
            Some(users) = ignored.next() => {
                thumbs.retain(|job| {
                    let keep = !users.contains(&job.sender);
                    if !keep && let Some(key) = job.preview_key() {
                        queued_previews.remove(key);
                    }
                    keep
                });
                full.retain(|job| !users.contains(&job.sender));
                gone.senders = users.iter().map(ToString::to_string).collect();
                for user in users {
                    let (store, account) = (service.store().clone(), account.clone());
                    blocking(move || store.remove_sender(&account, user.as_str())).await;
                }
            }
            gap = next_of(filled.as_mut()) => {
                tracing::debug!(room = %gap.room_id, events = gap.events.len(), "told of a filled gap");
                if let Some(room) = client.get_room(&gap.room_id) {
                    // The cache tells them oldest first.
                    let events = gap.events.into_iter().rev().map(|event| event.into_raw()).collect();
                    ears.left_out(events, &room).await;
                }
            }
            read = next_of(Some(&mut left_out)) => {
                if let Some(room) = client.get_room(&read.room_id) {
                    ears.left_out(read.events, &room).await;
                }
            }
            changed = settings.changed() => if changed.is_err() { break },
            changed = link_previews.changed() => {
                if changed.is_err() {
                    break;
                }
                // Drop queued preview lookups that the updated settings disallow.
                thumbs.retain(|job| {
                    let JobKind::Preview {
                        store_key,
                        encrypted_room,
                        ..
                    } = &job.kind
                    else {
                        return true;
                    };
                    let allowed = links.allow(&job.room_id, &job.sender, *encrypted_room);
                    if !allowed {
                        queued_previews.remove(store_key);
                    }
                    allowed
                });
            }
            Some(_) = sync.next() => live = is_live(&active),
            Some(_) = reach.next() => live = is_live(&active),
            changed = waiting.changed() => if changed.is_err() { break },
            changed = held.changed() => if changed.is_err() { break },
            _ = homeserver.changed.notified() => {}
            _ = tokio::time::sleep(timer) => {}
        }
    }
}

/// The next message of `from`; never where there is none to come. What a
/// slow reader missed is not pre-fetched.
async fn next_of<T: Clone>(from: Option<&mut broadcast::Receiver<T>>) -> T {
    if let Some(from) = from {
        loop {
            match from.recv().await {
                Ok(message) => return message,
                Err(broadcast::error::RecvError::Lagged(missed)) => {
                    tracing::debug!(missed, "filled gaps the pre-fetch did not hear");
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    }
    std::future::pending().await
}

/// The handlers of a pre-fetch task, removed when it ends, also when it is
/// stopped part way (the account stopped).
struct Listening {
    client: Client,
    handles: Vec<EventHandlerHandle>,
}

impl Drop for Listening {
    fn drop(&mut self) {
        for handle in self.handles.drain(..) {
            self.client.remove_event_handler(handle);
        }
    }
}

/// What was deleted lately: a fetch under way when its event was redacted,
/// its room left or its sender ignored is not stored when it ends.
#[derive(Default)]
struct Gone {
    events: Recent<OwnedEventId>,
    rooms: Recent<OwnedRoomId>,
    senders: HashSet<String>,
}

impl Gone {
    fn has(&self, job: &Job) -> bool {
        self.events.has(&job.event_id)
            || self.rooms.has(&job.room_id)
            || self.senders.contains(job.sender.as_str())
    }
}

/// The last few thousand of something: far more than can be under way.
struct Recent<T> {
    set: HashSet<T>,
    order: VecDeque<T>,
}

impl<T> Default for Recent<T> {
    fn default() -> Self {
        Self {
            set: HashSet::new(),
            order: VecDeque::new(),
        }
    }
}

impl<T: Clone + Eq + std::hash::Hash> Recent<T> {
    const KEPT: usize = 4096;

    fn note(&mut self, item: T) {
        if self.set.insert(item.clone()) {
            self.order.push_back(item);
            if self.order.len() > Self::KEPT
                && let Some(old) = self.order.pop_front()
            {
                self.set.remove(&old);
            }
        }
    }

    fn has(&self, item: &T) -> bool {
        self.set.contains(item)
    }
    fn forget(&mut self, item: &T) {
        if self.set.remove(item) {
            self.order.retain(|kept| kept != item);
        }
    }
}

/// Runs a short call of the store off the async threads, logging a
/// failure.
async fn blocking<T: Send + 'static>(
    call: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Option<T> {
    match tokio::task::spawn_blocking(call).await {
        Ok(Ok(value)) => Some(value),
        Ok(Err(error)) => {
            tracing::warn!(%error, "the media pre-fetch's store failed");
            None
        }
        Err(error) => {
            tracing::warn!(%error, "the media pre-fetch's store stopped");
            None
        }
    }
}

/// Starts the fetches there is room for: thumbnails first; a full file only
/// while no thumbnail waits for a free place, and while fewer than
/// `files_at_once` are under way at the homeserver.
#[allow(clippy::too_many_arguments)]
fn start(
    active: &Arc<Active>,
    service: &Arc<Service>,
    links: &LinkRules,
    homeserver: &Arc<Homeserver>,
    thumbs: &mut Vec<Job>,
    full: &mut Vec<Job>,
    queued_previews: &mut HashSet<String>,
    files_at_once: usize,
    running: &mut FuturesUnordered<BoxFuture<'static, (Job, Fetched, Flight)>>,
) {
    while !thumbs.is_empty() {
        let Ok(permit) = homeserver.thumbs.clone().try_acquire_owned() else {
            break;
        };
        let job = thumbs.pop().expect("not empty");
        // Set to Never while it waited.
        if service.is_never(active.user_id.as_str(), job.room_id.as_str()) {
            if let Some(key) = job.preview_key() {
                queued_previews.remove(key);
            }
            continue;
        }
        // Re-check link-preview permission right before asking the server.
        if let JobKind::Preview {
            store_key,
            encrypted_room,
            ..
        } = &job.kind
            && !links.allow(&job.room_id, &job.sender, *encrypted_room)
        {
            queued_previews.remove(store_key);
            continue;
        }
        running.push(fetch(
            active.clone(),
            service.clone(),
            homeserver.clone(),
            job,
            permit,
        ));
    }
    while !full.is_empty() && FULL_AT_ONCE - homeserver.full.available_permits() < files_at_once {
        let Ok(permit) = homeserver.full.clone().try_acquire_owned() else {
            break;
        };
        let job = full.pop().expect("not empty");
        // Set to Never while it waited.
        if service.is_never(active.user_id.as_str(), job.room_id.as_str()) {
            continue;
        }
        running.push(fetch(
            active.clone(),
            service.clone(),
            homeserver.clone(),
            job,
            permit,
        ));
    }
}

fn fetch(
    active: Arc<Active>,
    service: Arc<Service>,
    homeserver: Arc<Homeserver>,
    job: Job,
    permit: OwnedSemaphorePermit,
) -> BoxFuture<'static, (Job, Fetched, Flight)> {
    let key = job.flight_key(active.user_id.as_str());
    let flight = service.fly(key);
    Box::pin(in_own_task(async move {
        let fetched = fetch_one(&active, &service, &job).await;
        drop(permit);
        homeserver.changed.notify_waiters();
        (job, fetched, flight)
    }))
}

async fn fetch_one(active: &Active, service: &Service, job: &Job) -> Fetched {
    // Already kept (e.g., reposted media or link, or sync re-delivered an
    // event): never ask the homeserver again.
    {
        let (store, account) = (service.store().clone(), active.user_id.to_string());
        let (mxc, format) = (job.store_mxc().to_owned(), job.format());
        if blocking(move || store.has(&account, &mxc, &format)).await == Some(true) {
            return Fetched::AlreadyKept;
        }
    }
    match &job.kind {
        JobKind::Media {
            source,
            thumbnail,
            declared,
            ..
        } => {
            if declared.is_some_and(|size| size > job.limit) {
                return Fetched::TooLarge;
            }
            let mxc = match source {
                MediaSource::Plain(mxc) => mxc,
                MediaSource::Encrypted(file) => &file.url,
            };
            let settings = thumbnail.map(|(width, height)| {
                MediaThumbnailSettings::with_method(
                    Method::Scale,
                    UInt::from(width),
                    UInt::from(height),
                )
            });
            let response = match active.download_response(mxc, settings.as_ref()).await {
                Ok(response) => response,
                Err(error) => return judge(&error),
            };
            let body = match read_bounded(response, service, job.limit, judge).await {
                Ok(body) => body,
                Err(failed) => return failed,
            };
            if let MediaSource::Encrypted(file) = source {
                // Kept as the homeserver sent it, so its hash is checked now.
                let actual = Sha256::digest(&body);
                let matches = matches!(
                    file.hashes.get(&EncryptedFileHashAlgorithm::Sha256),
                    Some(EncryptedFileHash::Sha256(expected))
                        if expected.as_inner() == actual.as_slice()
                );
                if !matches {
                    return Fetched::Refused;
                }
            }
            Fetched::Body(body)
        }
        JobKind::Preview { url, day, .. } => {
            let response = match active.preview_url_response(url, *day).await {
                Ok(response) => response,
                Err(error) => return judge_preview(&error),
            };
            let body = match read_bounded(response, service, job.limit, judge_preview).await {
                Ok(body) => body,
                Err(failed) => return failed,
            };
            if crate::util::from_json_slice::<serde_json::Value>(&body)
                .ok()
                .is_none_or(|v| !v.is_object())
            {
                return Fetched::Refused;
            }
            Fetched::Body(body)
        }
    }
}

async fn read_bounded(
    response: matrix_sdk::reqwest::Response,
    service: &Service,
    limit: u64,
    classify: fn(&dirac_protocol::BackendError) -> Fetched,
) -> Result<Vec<u8>, Fetched> {
    if response
        .content_length()
        .is_some_and(|length| length > limit)
    {
        return Err(Fetched::TooLarge);
    }
    let mut download = super::download::MediaDownload::from_response(response);
    let mut body = Vec::new();
    loop {
        match download.next_part().await {
            Ok(Some(part)) => {
                service.count_received(part.len() as u64);
                if (body.len() + part.len()) as u64 > limit {
                    return Err(Fetched::TooLarge);
                }
                body.extend_from_slice(&part);
            }
            Ok(None) => return Ok(body),
            Err(error) => return Err(classify(&error)),
        }
    }
}

/// What a failed fetch says of the homeserver.
fn judge(error: &dirac_protocol::BackendError) -> Fetched {
    match error.matrix.as_ref().map(|m| (m.status, m.retry_after_ms)) {
        Some((429, after)) => Fetched::Strained(Outcome::TooMany(
            after.map(|ms| Duration::from_millis(u64::from(ms))),
        )),
        Some((500..=599, _)) => Fetched::Strained(Outcome::Strained),
        Some(_) => Fetched::Refused,
        None if error.code == dirac_protocol::ErrorCode::Network => {
            Fetched::Strained(Outcome::Strained)
        }
        None => Fetched::Refused,
    }
}

/// What a failed `/preview_url` lookup says of the homeserver: 429, 503/504,
/// and network errors strain the gate, whereas 4xx/500/502 (an unreachable
/// website or disabled previewer) only refuse this one link.
fn judge_preview(error: &dirac_protocol::BackendError) -> Fetched {
    match error.matrix.as_ref().map(|m| (m.status, m.retry_after_ms)) {
        Some((429, after)) => Fetched::Strained(Outcome::TooMany(
            after.map(|ms| Duration::from_millis(u64::from(ms))),
        )),
        Some((503 | 504, _)) => Fetched::Strained(Outcome::Strained),
        Some(_) => Fetched::Refused,
        None if error.code == dirac_protocol::ErrorCode::Network => {
            Fetched::Strained(Outcome::Strained)
        }
        None => Fetched::Refused,
    }
}

#[allow(clippy::too_many_arguments)]
async fn finish(
    service: &Arc<Service>,
    homeserver: &Arc<Homeserver>,
    links: &LinkRules,
    mut job: Job,
    fetched: Fetched,
    thumbs: &mut Vec<Job>,
    full: &mut Vec<Job>,
    queued_previews: &mut HashSet<String>,
    refused_previews: &mut Recent<String>,
) {
    let account = links.account.as_str();
    match fetched {
        Fetched::Body(body) => {
            service.record(homeserver, Outcome::Answered);
            let meta = Meta {
                pool: job.pool,
                account: account.to_owned(),
                room_id: job.room_id.to_string(),
                event_id: job.event_id.to_string(),
                sender: job.sender.to_string(),
                mxc: job.store_mxc().to_owned(),
                format: job.format(),
                encrypted: job.is_encrypted_media(),
                event_ts: job.event_ts,
                weight: job.weight,
            };
            let keeper = service.clone();
            let body_for_plan = matches!(job.kind, JobKind::Preview { .. }).then(|| body.clone());
            let put = blocking(move || keeper.keep(&meta, &body, now_ms())).await;
            if put == Some(Put::TooLarge) {
                tracing::debug!(event = %job.event_id, "too large for its pool");
            }
            if matches!(put, Some(Put::Stored | Put::Had)) {
                match &job.kind {
                    // Its thumbnail is made once the file is kept and its flight
                    // over, so a request of the page for the file is not held up by
                    // it.
                    JobKind::Media {
                        source: MediaSource::Encrypted(file),
                        generate: true,
                        ..
                    } => {
                        let (service, account, file) =
                            (service.clone(), account.to_owned(), file.clone());
                        tokio::spawn(async move {
                            make_thumbnail(&service, &account, &file, None).await;
                        });
                    }
                    JobKind::Preview {
                        url,
                        encrypted_room,
                        ..
                    } => {
                        let settings = service.settings();
                        if settings.enabled
                            && links.allow(&job.room_id, &job.sender, *encrypted_room)
                            && let Some(bytes) = body_for_plan
                            && let Ok(answer) =
                                crate::util::from_json_slice::<serde_json::Value>(&bytes)
                            && let Some(plan) = preview_image_plan(url, &answer)
                        {
                            let base = Base {
                                room_id: job.room_id.clone(),
                                event_id: job.event_id.clone(),
                                sender: job.sender.clone(),
                                event_ts: job.event_ts,
                                weight: job.weight,
                            };
                            let limit = settings.picture_limit.unwrap_or(u64::MAX);
                            let source = MediaSource::Plain(plan.mxc);
                            if let Some(size) = plan.thumbnail {
                                thumbs.push(base.job(
                                    Pool::Thumb,
                                    source.clone(),
                                    Some(size),
                                    None,
                                    limit,
                                ));
                                if thumbs.len() > QUEUE_KEPT {
                                    let dropped = thumbs.remove(0);
                                    if let Some(key) = dropped.preview_key() {
                                        queued_previews.remove(key);
                                    }
                                }
                            }
                            if plan.full {
                                full.push(base.job(
                                    Pool::Full,
                                    source,
                                    None,
                                    plan.declared_size,
                                    limit,
                                ));
                                if full.len() > QUEUE_KEPT {
                                    full.remove(0);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        Fetched::AlreadyKept => {}
        Fetched::TooLarge | Fetched::Refused => {
            service.record(homeserver, Outcome::Answered);
            if let Some(key) = job.preview_key() {
                refused_previews.note(key.to_owned());
            }
        }
        Fetched::Strained(outcome) => {
            service.record(homeserver, outcome);
            job.attempts += 1;
            if job.attempts < ATTEMPTS {
                let queue = if job.pool == Pool::Thumb {
                    thumbs
                } else {
                    full
                };
                queue.push(job);
                return;
            } else if let Some(key) = job.preview_key() {
                refused_previews.note(key.to_owned());
            }
        }
    }
    if let Some(key) = job.preview_key() {
        queued_previews.remove(key);
    }
}

/// How long an event that came before its room's key waits for it: a
/// picture is pre-fetched as it arrives, or not at all.
const KEY_PATIENCE: Duration = Duration::from_secs(600);
/// Events waiting for their key at once, at most.
const KEY_WAITERS: usize = 256;

/// A place among the events waiting for their key, given back when dropped.
struct Held(Arc<std::sync::atomic::AtomicUsize>);

impl Held {
    fn new(waiting: Arc<std::sync::atomic::AtomicUsize>) -> Option<Self> {
        use std::sync::atomic::Ordering::SeqCst;
        if waiting.fetch_add(1, SeqCst) >= KEY_WAITERS {
            waiting.fetch_sub(1, SeqCst);
            return None;
        }
        Some(Self(waiting))
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// The fetches a message someone else posted asks for.
async fn message_heard(
    event: &OriginalSyncRoomMessageEvent,
    room: &Room,
    links: &LinkRules,
    me: Option<&OwnedUserId>,
) -> Vec<Job> {
    let (service, account) = (&links.service, links.account.as_str());
    let settings = service.settings();
    if !settings.enabled || Some(&event.sender) == me {
        return Vec::new();
    }
    let Some(weight) = eligible(room, &event.sender, service, account, &settings).await else {
        return Vec::new();
    };
    let base = Base {
        room_id: room.room_id().to_owned(),
        event_id: event.event_id.clone(),
        sender: event.sender.clone(),
        event_ts: u64::from(event.origin_server_ts.get()),
        weight,
    };
    let mut jobs = match &event.content.msgtype {
        MessageType::Image(image) => {
            let info = image.info.as_deref();
            picture_jobs(
                &base,
                &image.source,
                info.and_then(|i| i.thumbnail_source.clone()),
                info.and_then(|i| i.size).map(u64::from),
                &settings,
            )
        }
        MessageType::Video(video) => {
            let info = video.info.as_deref();
            let mut jobs = Vec::new();
            if let Some(poster) = info.and_then(|i| i.thumbnail_source.clone()) {
                jobs.push(base.job(Pool::Thumb, poster, None, None, THUMBNAIL_LIMIT));
            }
            if settings.videos {
                jobs.push(base.job(
                    Pool::Video,
                    video.source.clone(),
                    None,
                    info.and_then(|i| i.size).map(u64::from),
                    settings.video_limit,
                ));
            }
            jobs
        }
        _ => Vec::new(),
    };
    let encrypted_room = match room.encryption_state() {
        EncryptionState::NotEncrypted => Some(false),
        EncryptionState::Encrypted => Some(true),
        // Never ask the homeserver about links while encryption is unknown.
        EncryptionState::Unknown => None,
    };
    if let Some(encrypted_room) = encrypted_room
        && links.allow(room.room_id(), &event.sender, encrypted_room)
    {
        let day = preview_day(base.event_ts);
        for url in urls_of_message(&event.content) {
            let store_key = preview_store_key(&url, day);
            jobs.push(base.preview_job(url, day, store_key, encrypted_room));
        }
    }
    jobs
}

/// The fetch a sticker someone else posted asks for.
async fn sticker_heard(
    event: &OriginalSyncStickerEvent,
    room: &Room,
    service: &Service,
    account: &str,
    me: Option<&OwnedUserId>,
) -> Vec<Job> {
    let settings = service.settings();
    if !settings.enabled || Some(&event.sender) == me {
        return Vec::new();
    }
    let Some(weight) = eligible(room, &event.sender, service, account, &settings).await else {
        return Vec::new();
    };
    let base = Base {
        room_id: room.room_id().to_owned(),
        event_id: event.event_id.clone(),
        sender: event.sender.clone(),
        event_ts: u64::from(event.origin_server_ts.get()),
        weight,
    };
    let source: MediaSource = event.content.source.clone().into();
    picture_jobs(
        &base,
        &source,
        event.content.info.thumbnail_source.clone(),
        event.content.info.size.map(u64::from),
        &settings,
    )
}

/// What hears the events of an account: from sync, and those a sync left out
/// once something reads them. It holds no client: the client holds its
/// handlers, and after the account stopped nothing of it may keep the client
/// alive, which a clear of the cache or a sign-out waits for.
#[derive(Clone)]
struct Ears {
    service: Arc<Service>,
    account: String,
    links: LinkRules,
    me: Option<OwnedUserId>,
    heard: mpsc::UnboundedSender<Heard>,
    /// Events waiting for their key (`Held`).
    waiting: Arc<std::sync::atomic::AtomicUsize>,
}

impl Ears {
    /// The fetches an event asks for.
    async fn jobs_of(&self, event: &AnySyncTimelineEvent, room: &Room) -> Vec<Job> {
        let AnySyncTimelineEvent::MessageLike(event) = event else {
            return Vec::new();
        };
        match event {
            AnySyncMessageLikeEvent::RoomMessage(SyncMessageLikeEvent::Original(message)) => {
                self.message(message, room).await
            }
            AnySyncMessageLikeEvent::Sticker(SyncMessageLikeEvent::Original(sticker)) => {
                self.sticker(sticker, room).await
            }
            _ => Vec::new(),
        }
    }

    async fn message(&self, event: &OriginalSyncRoomMessageEvent, room: &Room) -> Vec<Job> {
        message_heard(event, room, &self.links, self.me.as_ref()).await
    }

    async fn sticker(&self, event: &OriginalSyncStickerEvent, room: &Room) -> Vec<Job> {
        sticker_heard(event, room, &self.service, &self.account, self.me.as_ref()).await
    }

    fn tell(&self, jobs: Vec<Job>, late: bool) {
        if !jobs.is_empty() {
            let _ = self.heard.send(if late {
                Heard::Late(jobs)
            } else {
                Heard::Jobs(jobs)
            });
        }
    }

    /// Reads an event that came before its room's key once the key comes. A
    /// waiter ends with the pre-fetch task, whose end closes `heard`.
    fn wait_for_key(&self, event: Raw<OriginalSyncRoomEncryptedEvent>, room: Room, late: bool) {
        if !self.service.settings().enabled || self.heard.is_closed() {
            return;
        }
        let Some(held) = Held::new(self.waiting.clone()) else {
            return;
        };
        let ears = self.clone();
        tokio::spawn(async move {
            let _held = held;
            let Some(keys) = room.client().encryption().room_keys_received_stream().await else {
                return;
            };
            let mut keys = std::pin::pin!(keys);
            let _ = tokio::time::timeout(KEY_PATIENCE, async {
                loop {
                    // Without its key the answer is the event as it came.
                    if let Ok(decrypted) = room.decrypt_event(&event, None).await
                        && !decrypted.kind.is_utd()
                        && let Ok(read) = decrypted.raw().deserialize()
                    {
                        ears.tell(ears.jobs_of(&read, &room).await, late);
                        return;
                    }
                    tokio::select! {
                        key = keys.next() => if key.is_none() {
                            return;
                        },
                        () = ears.heard.closed() => return,
                    }
                }
            })
            .await;
        });
    }

    /// Hears the events of `room` that a sync left out, newest first. Those
    /// sent before the pre-fetch was switched on are not new; what they
    /// deleted is deleted all the same.
    async fn left_out(&self, events: Vec<Raw<AnySyncTimelineEvent>>, room: &Room) {
        let rules = room.clone_info().room_version_rules_or_default().redaction;
        let events: Vec<AnySyncTimelineEvent> = events
            .iter()
            .filter_map(|event| match event.deserialize() {
                Ok(AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::RoomEncrypted(
                    SyncMessageLikeEvent::Original(sealed),
                ))) => {
                    if self.is_new(u64::from(sealed.origin_server_ts.get())) {
                        self.wait_for_key(event.cast_ref_unchecked().clone(), room.clone(), true);
                    }
                    None
                }
                Ok(event) => Some(event),
                Err(_) => None,
            })
            .collect();
        for event in &events {
            if let AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::RoomRedaction(
                redaction,
            )) = event
                && let Some(event_id) = redaction.redacts(&rules)
            {
                let _ = self.heard.send(Heard::Redacted(event_id.to_owned()));
            }
        }
        for event in &events {
            let new = self.is_new(u64::from(event.origin_server_ts().get()));
            let jobs = if new {
                self.jobs_of(event, room).await
            } else {
                Vec::new()
            };
            tracing::debug!(room = %room.room_id(), event = %event.event_id(), new, jobs = jobs.len(), "left out");
            if new {
                self.tell(jobs, true);
            }
        }
    }

    fn is_new(&self, sent_at: u64) -> bool {
        self.service
            .enabled_since()
            .is_some_and(|since| sent_at >= since)
    }
}

/// Listens to sync for the media to fetch, and for what deletes it.
fn listen(client: &Client, ears: &Ears) -> Vec<EventHandlerHandle> {
    let messages = {
        let ears = ears.clone();
        client.add_event_handler(move |event: OriginalSyncRoomMessageEvent, room: Room| {
            let ears = ears.clone();
            async move { ears.tell(ears.message(&event, &room).await, false) }
        })
    };
    let stickers = {
        let ears = ears.clone();
        client.add_event_handler(move |event: OriginalSyncStickerEvent, room: Room| {
            let ears = ears.clone();
            async move { ears.tell(ears.sticker(&event, &room).await, false) }
        })
    };
    let undecrypted = {
        let ears = ears.clone();
        client.add_event_handler(
            move |event: Raw<OriginalSyncRoomEncryptedEvent>, room: Room| {
                let ears = ears.clone();
                async move { ears.wait_for_key(event, room, false) }
            },
        )
    };
    let redactions = {
        let heard = ears.heard.clone();
        client.add_event_handler(move |event: SyncRoomRedactionEvent, room: Room| {
            let heard = heard.clone();
            async move {
                let rules = room.clone_info().room_version_rules_or_default().redaction;
                if let Some(event_id) = event.redacts(&rules) {
                    let _ = heard.send(Heard::Redacted(event_id.to_owned()));
                }
            }
        })
    };
    let (heard, me) = (ears.heard.clone(), ears.me.clone());
    let membership = client.add_event_handler(move |event: SyncRoomMemberEvent, room: Room| {
        let (heard, me) = (heard.clone(), me.clone());
        async move {
            if Some(event.state_key()) == me.as_ref()
                && matches!(
                    event.membership(),
                    MembershipState::Leave | MembershipState::Ban
                )
            {
                let _ = heard.send(Heard::Left(room.room_id().to_owned()));
            }
        }
    });
    vec![messages, stickers, undecrypted, redactions, membership]
}

/// What every job of one event shares.
struct Base {
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
    sender: OwnedUserId,
    event_ts: u64,
    weight: u32,
}

impl Base {
    fn job(
        &self,
        pool: Pool,
        source: MediaSource,
        thumbnail: Option<(u32, u32)>,
        declared: Option<u64>,
        limit: u64,
    ) -> Job {
        Job {
            pool,
            room_id: self.room_id.clone(),
            event_id: self.event_id.clone(),
            sender: self.sender.clone(),
            event_ts: self.event_ts,
            weight: self.weight,
            kind: JobKind::Media {
                source,
                thumbnail,
                declared,
                generate: false,
            },
            limit,
            attempts: 0,
        }
    }

    fn preview_job(&self, url: String, day: u64, store_key: String, encrypted_room: bool) -> Job {
        Job {
            pool: Pool::Thumb,
            room_id: self.room_id.clone(),
            event_id: self.event_id.clone(),
            sender: self.sender.clone(),
            event_ts: self.event_ts,
            weight: self.weight,
            kind: JobKind::Preview {
                url,
                day,
                store_key,
                encrypted_room,
            },
            limit: PREVIEW_JSON_LIMIT,
            attempts: 0,
        }
    }
}

/// The fetches of a picture: its thumbnail first (the event's own, or the
/// homeserver's of a plain file), then the file.
fn picture_jobs(
    base: &Base,
    source: &MediaSource,
    thumbnail: Option<MediaSource>,
    declared: Option<u64>,
    settings: &Settings,
) -> Vec<Job> {
    let mut jobs = Vec::new();
    let thumbnail_missing = thumbnail.is_none() && matches!(source, MediaSource::Encrypted(_));
    match (thumbnail, source) {
        (Some(thumbnail), _) => {
            jobs.push(base.job(Pool::Thumb, thumbnail, None, None, THUMBNAIL_LIMIT));
        }
        // Held to the picture's limit, not a thumbnail's: some homeservers
        // (Conduwuit's family) answer a thumbnail as large as the timeline's
        // with the file itself, which is then what the page loads.
        (None, MediaSource::Plain(_)) => jobs.push(base.job(
            Pool::Thumb,
            source.clone(),
            Some(TIMELINE_THUMBNAIL),
            None,
            settings.picture_limit.unwrap_or(u64::MAX),
        )),
        // An encrypted picture without a thumbnail: the homeserver cannot
        // make one; it is made here of the file.
        (None, MediaSource::Encrypted(_)) => {}
    }
    let mut file = base.job(
        Pool::Full,
        source.clone(),
        None,
        declared,
        settings.picture_limit.unwrap_or(u64::MAX),
    );
    if let JobKind::Media { generate, .. } = &mut file.kind {
        *generate = thumbnail_missing;
    }
    jobs.push(file);
    jobs
}

/// Whether media in `room` from `sender` is fetched, and with which weight.
async fn eligible(
    room: &Room,
    sender: &matrix_sdk::ruma::UserId,
    service: &Service,
    account: &str,
    settings: &Settings,
) -> Option<u32> {
    if room.client().is_user_ignored(sender).await {
        return None;
    }
    room_weight(room, service, account, settings).await
}

/// Whether the pre-fetch covers `room`, whoever posts in it, and the weight
/// of its fetches: favorites and direct chats go first.
pub(super) async fn room_weight(
    room: &Room,
    service: &Service,
    account: &str,
    settings: &Settings,
) -> Option<u32> {
    if room.state() != RoomState::Joined {
        return None;
    }
    if room.cached_user_defined_notification_mode() == Some(RoomNotificationMode::Mute) {
        return None;
    }
    match service.room_choice(account, room.room_id().as_str()) {
        Some(RoomChoice::Never) => return None,
        Some(RoomChoice::Always) => {}
        None => {
            if room.is_low_priority() {
                return None;
            }
            if !settings.large_public_rooms
                && room.is_public().unwrap_or(false)
                && room.joined_members_count() > LARGE_PUBLIC_ROOM
            {
                return None;
            }
        }
    }
    let favored = room.is_favourite() || room.is_direct().await.unwrap_or(false);
    Some(if favored { 2 } else { 1 })
}

/// Whether a request is one the pre-fetch stores in this form.
pub(crate) fn stored_format(format: &MediaFormat) -> Format {
    match format {
        MediaFormat::File => Format::File,
        MediaFormat::Thumbnail(settings) => Format::Thumbnail {
            crop: settings.method == Method::Crop,
            width: u32::try_from(u64::from(settings.width)).unwrap_or(u32::MAX),
            height: u32::try_from(u64::from(settings.height)).unwrap_or(u32::MAX),
        },
    }
}

/// The size thumbnails are made at here: the timeline's.
const GENERATED_FORMAT: Format = Format::Thumbnail {
    crop: false,
    width: TIMELINE_THUMBNAIL.0,
    height: TIMELINE_THUMBNAIL.1,
};

/// What a thumbnail made of an encrypted file is kept under: its address
/// and a hash of its key and IV, so that only a request that has the key
/// finds it (what is kept of it is the picture, not ciphertext).
fn generated_address(file: &matrix_sdk::ruma::events::room::EncryptedFile) -> String {
    let key = Sha256::digest(serde_json::to_vec(&file.info).unwrap_or_default());
    let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}#{hex}", file.url)
}

/// How long a request of the page waits for a thumbnail worker to be free
/// before it is answered with the file instead.
const WORKER_PATIENCE: Duration = Duration::from_secs(2);

/// What seals a thumbnail made of `file` on a host without a store key: None
/// for an attachment of a kind unknown here.
fn picture_key(file: &matrix_sdk::ruma::events::room::EncryptedFile) -> Option<StoreKey> {
    match &file.info {
        EncryptedFileInfo::V2(keys) => Some(StoreKey::of_a_picture(keys.k.as_inner())),
        _ => None,
    }
}

/// What is kept of a thumbnail made of `file`, under `address`: the
/// thumbnail, or an empty entry where none can be made of the picture
/// (`Refusal::of_the_picture`). None where nothing is kept yet.
async fn kept_thumbnail(
    service: &Service,
    account: &str,
    address: &str,
    file: &matrix_sdk::ruma::events::room::EncryptedFile,
) -> Option<Option<Vec<u8>>> {
    let store = service.store().clone();
    let (account, name) = (account.to_owned(), address.to_owned());
    let kept = blocking(move || store.get(&account, &name, &GENERATED_FORMAT, now_ms()))
        .await
        .flatten()?;
    let body = if kept.encrypted {
        picture_key(file)?.open(address, &kept.body).ok()?
    } else {
        kept.body
    };
    Some((!body.is_empty()).then(|| body.to_vec()))
}

/// A thumbnail of the encrypted picture `file`, which its homeserver
/// cannot make, made by a worker of the file the store keeps, and kept with
/// it: it goes when the file's event, room or sender goes. None where the
/// file is not kept, is small enough to show as it is, or no thumbnail can
/// be made of it, which is kept too so that no worker is started for it
/// again; also where no worker is free within `patience`.
async fn make_thumbnail(
    service: &Arc<Service>,
    account: &str,
    file: &matrix_sdk::ruma::events::room::EncryptedFile,
    patience: Option<Duration>,
) -> Option<Vec<u8>> {
    use crate::prefetch::thumbnail::{GENERATE_FROM, MAX_INPUT, start::in_worker};
    let address = generated_address(file);
    if let Some(kept) = kept_thumbnail(service, account, &address, file).await {
        return kept;
    }
    let worker = service.thumbnail_worker()?;
    let url = file.url.to_string();
    let store = service.store().clone();
    let (a, u) = (account.to_owned(), url.clone());
    let (meta, size) = blocking(move || store.meta(&a, &u, &Format::File))
        .await
        .flatten()?;
    if !meta.encrypted || size < GENERATE_FROM {
        return None;
    }
    let made = Meta {
        pool: Pool::Generated,
        mxc: address.clone(),
        format: GENERATED_FORMAT,
        encrypted: false,
        ..meta
    };
    // An empty body says that none can be made, which is nobody's secret.
    let keep = |body: Vec<u8>| {
        let (store, mut made, url) = (service.store().clone(), made.clone(), url.clone());
        let seal = (!store.is_sealed() && !body.is_empty()).then(|| picture_key(file));
        async move {
            blocking(move || {
                let body = match seal {
                    None => body,
                    Some(key) => {
                        made.encrypted = true;
                        key.ok_or("an attachment of an unknown kind")?
                            .seal(&made.mxc, &body)?
                    }
                };
                store.put_derived(&made, &body, now_ms(), &url, &Format::File)
            })
            .await
        }
    };
    if size > MAX_INPUT as u64 {
        keep(Vec::new()).await;
        return None;
    }
    // One at a time per picture: another request or job for it waits for
    // that one and reads what it kept.
    let key = format!("{account}\nmade\n{address}");
    let Some(_making) = service.try_fly(key.clone()) else {
        let patience = patience.unwrap_or(crate::prefetch::thumbnail::WALL_TIME * 2);
        service.landed(&key, patience).await;
        return kept_thumbnail(service, account, &address, file)
            .await
            .flatten();
    };
    // Nothing is read or decrypted before a worker is free: what waits
    // holds no copy of the picture.
    let _turn = match patience {
        Some(patience) => tokio::time::timeout(patience, service.making.acquire())
            .await
            .ok()?
            .ok()?,
        None => service.making.acquire().await.ok()?,
    };
    // Made meanwhile, by the pre-fetch or another request.
    if let Some(kept) = kept_thumbnail(service, account, &address, file).await {
        return kept;
    }
    let store = service.store().clone();
    let (a, u, f) = (account.to_owned(), url.clone(), file.clone());
    let plain = tokio::task::spawn_blocking(move || {
        let kept = store.get(&a, &u, &Format::File, now_ms()).ok()??;
        if !kept.encrypted {
            return None;
        }
        // Decrypted where it lies, so no other copy is made.
        let mut plain = kept.body;
        let mut decrypt = super::download::Decrypt::new(f.into()).ok()?;
        decrypt.part(&mut plain);
        decrypt.finish().ok()?;
        Some(plain)
    })
    .await
    .ok()??;
    let worker_made = in_worker(&worker, &plain, TIMELINE_THUMBNAIL.0, TIMELINE_THUMBNAIL.1).await;
    drop(plain);
    match worker_made {
        Ok((thumbnail, _)) => match keep(thumbnail.clone()).await {
            Some(Put::Stored | Put::Had) => Some(thumbnail),
            // Its event was deleted meanwhile: neither kept nor shown.
            _ => None,
        },
        Err(refusal) if refusal.of_the_picture() => {
            tracing::debug!(%refusal, "no thumbnail made");
            keep(Vec::new()).await;
            None
        }
        Err(crate::prefetch::thumbnail::Refusal::Unconfined(why)) => {
            service.thumbnail_worker_unavailable(&why);
            None
        }
        Err(refusal) => {
            tracing::debug!(%refusal, "no thumbnail made this time");
            None
        }
    }
}

/// How long a request of the page waits for a pre-fetch of the same item
/// under way before it asks the homeserver itself.
const FLIGHT_PATIENCE: Duration = Duration::from_secs(15);

impl Active {
    /// What the pre-fetch holds for `request`, decrypted when its source is
    /// encrypted (its hash checked again): None when it holds nothing for
    /// it, or nothing this request's key opens. A pre-fetch of it under way
    /// is waited for, a while.
    pub(super) async fn prefetched(
        &self,
        request: &matrix_sdk::media::MediaRequestParameters,
    ) -> crate::error::Result<Option<Vec<u8>>> {
        let Some(service) = self.prefetch.clone() else {
            return Ok(None);
        };
        let (mxc, file) = match &request.source {
            MediaSource::Plain(mxc) => (mxc.to_string(), None),
            MediaSource::Encrypted(file) => (file.url.to_string(), Some(file.as_ref().clone())),
        };
        let format = stored_format(&request.format);
        let account = self.user_id.to_string();
        let key = flight_key(&account, &mxc, matches!(format, Format::Thumbnail { .. }));
        service.landed(&key, FLIGHT_PATIENCE).await;
        let store = service.store().clone();
        let Some(Some(cached)) =
            blocking(move || store.get(&account, &mxc, &format, now_ms())).await
        else {
            return Ok(None);
        };
        Ok(match (cached.encrypted, file) {
            (true, Some(file)) => {
                let mut body = cached.body.to_vec();
                let mut decrypt = super::download::Decrypt::new(file.into())?;
                decrypt.part(&mut body);
                // Another key for the same address (another event naming
                // it) opens nothing: the homeserver is asked.
                decrypt.finish().is_ok().then_some(body)
            }
            // The ciphertext asked for by its plain address, or a plain file.
            (_, None) => Some(cached.body.to_vec()),
            (false, Some(_)) => None,
        })
    }

    /// A thumbnail of an encrypted picture already made and kept on disk,
    /// without starting a worker or waiting on a fetch (for `kept_media`).
    pub(super) async fn kept_made_thumbnail(
        &self,
        request: &matrix_sdk::media::MediaRequestParameters,
    ) -> Option<Vec<u8>> {
        let (MediaSource::Encrypted(file), MediaFormat::Thumbnail(_)) =
            (&request.source, &request.format)
        else {
            return None;
        };
        let service = self.prefetch.clone()?;
        match stored_format(&request.format) {
            Format::Thumbnail {
                crop: false,
                width,
                height,
            } if width <= TIMELINE_THUMBNAIL.0 && height <= TIMELINE_THUMBNAIL.1 => {}
            _ => return None,
        }
        let account = self.user_id.to_string();
        let address = generated_address(file);
        kept_thumbnail(&service, &account, &address, file)
            .await
            .flatten()
    }

    /// A thumbnail of an encrypted picture, which its homeserver cannot
    /// make, for a request of the page: the one made here, or one made now
    /// of the file the pre-fetch keeps (waiting a while for a fetch of the
    /// file under way, and for a worker). None where there is none: the
    /// request is then answered with the whole file.
    pub(super) async fn made_thumbnail(
        &self,
        request: &matrix_sdk::media::MediaRequestParameters,
    ) -> Option<Vec<u8>> {
        let (MediaSource::Encrypted(file), MediaFormat::Thumbnail(_)) =
            (&request.source, &request.format)
        else {
            return None;
        };
        let service = self.prefetch.clone()?;
        // Only what the one made here answers: a scale thumbnail no larger.
        match stored_format(&request.format) {
            Format::Thumbnail {
                crop: false,
                width,
                height,
            } if width <= TIMELINE_THUMBNAIL.0 && height <= TIMELINE_THUMBNAIL.1 => {}
            _ => return None,
        }
        let account = self.user_id.to_string();
        service
            .landed(
                &flight_key(&account, file.url.as_str(), false),
                FLIGHT_PATIENCE,
            )
            .await;
        make_thumbnail(&service, &account, file, Some(WORKER_PATIENCE)).await
    }

    /// Deletes what was pre-fetched of a room the account is no longer in,
    /// when it learns so other than by sync (`reconcile`).
    pub(super) async fn prefetch_left(&self, room_id: &matrix_sdk::ruma::RoomId) {
        if let Some(service) = self.prefetch.clone() {
            let (account, room) = (self.user_id.to_string(), room_id.to_string());
            blocking(move || service.store().remove_room(&account, &room)).await;
        }
    }

    fn prefetch_service(&self) -> crate::error::Result<Arc<Service>> {
        self.prefetch.clone().ok_or_else(|| {
            dirac_protocol::BackendError::unsupported("this app does not pre-fetch media")
        })
    }

    /// `prefetch.roomChoice`.
    pub(super) fn room_prefetch(
        &self,
        room: dirac_protocol::rooms::RoomParams,
    ) -> crate::error::Result<dirac_protocol::prefetch::RoomPrefetch> {
        Ok(self
            .prefetch_service()?
            .room_prefetch(self.user_id.as_str(), &room.room_id))
    }

    /// A cached `/_matrix/client/v1/media/preview_url` response for `url` on
    /// the UTC day of `ts`, waiting briefly if a pre-fetch of it is already in
    /// flight.
    pub(super) async fn prefetched_url_preview(
        &self,
        url: &str,
        ts: u64,
    ) -> Option<serde_json::Value> {
        let service = self.prefetch.clone()?;
        let account = self.user_id.to_string();
        let store_key = preview_store_key(url, preview_day(ts));
        let flight = preview_flight_key(&account, &store_key);
        service.landed(&flight, FLIGHT_PATIENCE).await;
        let store = service.store().clone();
        let cached = blocking(move || store.get(&account, &store_key, &Format::File, now_ms()))
            .await
            .flatten()?;
        crate::util::from_json_slice(&cached.body).ok()
    }

    /// `prefetch.setRoomChoice`: `never` deletes what the room left.
    pub(super) async fn set_room_prefetch(
        &self,
        p: dirac_protocol::prefetch::SetRoomPrefetchParams,
    ) -> crate::error::Result<()> {
        let service = self.prefetch_service()?;
        let account = self.user_id.to_string();
        tokio::task::spawn_blocking(move || {
            service.set_room_prefetch(&account, &p.room_id, p.choice)
        })
        .await
        .map_err(|e| dirac_protocol::BackendError::internal(e.to_string()))?
        .map_err(dirac_protocol::BackendError::internal)?;
        Ok(())
    }

    /// `prefetch.setLinkPreviews`.
    pub(super) async fn set_link_previews(
        &self,
        p: dirac_protocol::prefetch::PrefetchLinkPreviews,
    ) -> crate::error::Result<()> {
        let service = self.prefetch_service()?;
        let account = self.user_id.to_string();
        tokio::task::spawn_blocking(move || service.set_link_previews(&account, p))
            .await
            .map_err(|e| dirac_protocol::BackendError::internal(e.to_string()))?
            .map_err(dirac_protocol::BackendError::internal)?;
        Ok(())
    }
}
