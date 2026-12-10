//! An account's media pre-fetch: the pictures other people post are
//! fetched as they arrive through sync, thumbnails first, into the host's
//! pre-fetch store (`crate::prefetch`). New arrivals only: nothing older is
//! fetched when the feature is switched on, nor after a restart.
//!
//! It always yields: to media the user is waiting for, to a homeserver that
//! shows strain, to a sync that is not live, and to the network limit.

use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
    time::Duration,
};

use futures_util::{StreamExt, future::BoxFuture, stream::FuturesUnordered};
use matrix_sdk::{
    Client, Room, RoomState,
    event_handler::EventHandlerHandle,
    media::{MediaFormat, MediaThumbnailSettings},
    notification_settings::RoomNotificationMode,
    ruma::{
        OwnedEventId, OwnedRoomId, OwnedUserId, UInt,
        events::{
            room::{
                EncryptedFileHash, EncryptedFileHashAlgorithm, MediaSource,
                member::{MembershipState, SyncRoomMemberEvent},
                message::{MessageType, OriginalSyncRoomMessageEvent},
                redaction::SyncRoomRedactionEvent,
            },
            sticker::OriginalSyncStickerEvent,
        },
        media::Method,
    },
};
use matrix_sdk_ui::sync_service::State;
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, mpsc};

use super::Active;
use crate::prefetch::{
    Format, Meta, Pool, Put,
    gate::Outcome,
    service::{Flight, Homeserver, RoomChoice, Service, Settings, flight_key, now_ms},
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

/// One fetch to make.
#[derive(Clone, Debug)]
struct Job {
    pool: Pool,
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
    sender: OwnedUserId,
    event_ts: u64,
    weight: u32,
    source: MediaSource,
    /// A homeserver thumbnail of a plain file, else the file itself.
    thumbnail: Option<(u32, u32)>,
    /// What the event says the size is.
    declared: Option<u64>,
    /// The most it may hold.
    limit: u64,
    attempts: u8,
}

impl Job {
    fn mxc(&self) -> &matrix_sdk::ruma::MxcUri {
        match &self.source {
            MediaSource::Plain(mxc) => mxc,
            MediaSource::Encrypted(file) => &file.url,
        }
    }

    fn format(&self) -> Format {
        match self.thumbnail {
            Some((width, height)) => Format::Thumbnail {
                crop: false,
                width,
                height,
            },
            None => Format::File,
        }
    }
}

enum Heard {
    Jobs(Vec<Job>),
    Redacted(OwnedEventId),
    Left(OwnedRoomId),
}

/// How a fetch ended.
enum Fetched {
    Body(Vec<u8>),
    /// Larger than its limit: dropped.
    TooLarge,
    /// The homeserver refused this item, or it did not match its hash:
    /// dropped.
    Refused,
    /// The homeserver showed strain: tried again later.
    Strained(Outcome),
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
    let handlers = listen(&client, &service, &account, heard);
    let mut settings = service.subscribe();
    let mut sync = active.sync.state();
    let mut refused = active.refused.subscribe();
    // Live while the sync runs and the homeserver has not refused it for
    // long (`session::REFUSED_FOR`).
    let is_live = |active: &Active| {
        matches!(active.sync.state().get(), State::Running) && !active.refused.get()
    };
    let mut live = is_live(&active);
    let mut waiting = active.media_waiting.subscribe();
    let mut ignored = client.subscribe_to_ignore_user_list_changes();
    let mut thumbs: Vec<Job> = Vec::new();
    let mut full: Vec<Job> = Vec::new();
    let mut running: FuturesUnordered<BoxFuture<'static, (Job, Fetched, Flight)>> =
        FuturesUnordered::new();
    let mut gone = Gone::default();
    loop {
        let enabled = settings.borrow().enabled;
        if !enabled {
            // New arrivals only: what was waiting is not fetched later.
            thumbs.clear();
            full.clear();
        }
        let pause = (|| {
            if !enabled || !live || *waiting.borrow() > 0 {
                return Some(None);
            }
            if let Some(wait) = service.over_limit() {
                return Some(Some(wait));
            }
            homeserver.gate.lock().unwrap().wait(now_ms()).map(Some)
        })();
        if pause.is_none() {
            start(
                &active,
                &service,
                &homeserver,
                &mut thumbs,
                &mut full,
                &mut running,
            );
        }
        let timer = match pause {
            Some(Some(wait)) => wait,
            // Woken by what it waits for.
            _ => Duration::from_secs(3600),
        };
        tokio::select! {
            heard = hearing.recv() => match heard {
                Some(Heard::Jobs(jobs)) => {
                    if settings.borrow().enabled {
                        for job in jobs {
                            // Joined again since it was left.
                            gone.rooms.forget(&job.room_id);
                            let queue = if job.pool == Pool::Thumb { &mut thumbs } else { &mut full };
                            queue.push(job);
                            if queue.len() > QUEUE_KEPT {
                                queue.remove(0);
                            }
                        }
                    }
                }
                Some(Heard::Redacted(event_id)) => {
                    thumbs.retain(|job| job.event_id != event_id);
                    full.retain(|job| job.event_id != event_id);
                    gone.events.note(event_id.clone());
                    let (store, account) = (service.store().clone(), account.clone());
                    blocking(move || store.remove_event(&account, event_id.as_str())).await;
                }
                Some(Heard::Left(room_id)) => {
                    thumbs.retain(|job| job.room_id != room_id);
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
                finish(&service, &homeserver, &account, job, fetched, &mut thumbs, &mut full).await;
                // A request of the page waiting for it reads the store now.
                drop(flight);
            }
            Some(users) = ignored.next() => {
                thumbs.retain(|job| !users.contains(&job.sender));
                full.retain(|job| !users.contains(&job.sender));
                gone.senders = users.iter().map(ToString::to_string).collect();
                for user in users {
                    let (store, account) = (service.store().clone(), account.clone());
                    blocking(move || store.remove_sender(&account, user.as_str())).await;
                }
            }
            changed = settings.changed() => if changed.is_err() { break },
            Some(_) = sync.next() => live = is_live(&active),
            Some(_) = refused.next() => live = is_live(&active),
            changed = waiting.changed() => if changed.is_err() { break },
            _ = homeserver.changed.notified() => {}
            _ = tokio::time::sleep(timer) => {}
        }
    }
    for handle in handlers {
        client.remove_event_handler(handle);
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
/// while no thumbnail waits for a free place.
fn start(
    active: &Arc<Active>,
    service: &Arc<Service>,
    homeserver: &Arc<Homeserver>,
    thumbs: &mut Vec<Job>,
    full: &mut Vec<Job>,
    running: &mut FuturesUnordered<BoxFuture<'static, (Job, Fetched, Flight)>>,
) {
    while !thumbs.is_empty() {
        let Ok(permit) = homeserver.thumbs.clone().try_acquire_owned() else {
            break;
        };
        let job = thumbs.pop().expect("not empty");
        running.push(fetch(active.clone(), service.clone(), job, permit));
    }
    while !full.is_empty() {
        let Ok(permit) = homeserver.full.clone().try_acquire_owned() else {
            break;
        };
        let job = full.pop().expect("not empty");
        running.push(fetch(active.clone(), service.clone(), job, permit));
    }
}

fn fetch(
    active: Arc<Active>,
    service: Arc<Service>,
    job: Job,
    permit: OwnedSemaphorePermit,
) -> BoxFuture<'static, (Job, Fetched, Flight)> {
    let key = flight_key(
        active.user_id.as_str(),
        job.mxc().as_str(),
        job.thumbnail.is_some(),
    );
    let flight = service.fly(key);
    Box::pin(async move {
        let fetched = fetch_one(&active, &service, &job).await;
        drop(permit);
        (job, fetched, flight)
    })
}

async fn fetch_one(active: &Active, service: &Service, job: &Job) -> Fetched {
    if job.declared.is_some_and(|size| size > job.limit) {
        return Fetched::TooLarge;
    }
    let settings = job.thumbnail.map(|(width, height)| {
        MediaThumbnailSettings::with_method(Method::Scale, UInt::from(width), UInt::from(height))
    });
    let response = match active.download_response(job.mxc(), settings.as_ref()).await {
        Ok(response) => response,
        Err(error) => return judge(&error),
    };
    if response
        .content_length()
        .is_some_and(|length| length > job.limit)
    {
        return Fetched::TooLarge;
    }
    let mut download = super::download::MediaDownload::from_response(response);
    let mut body = Vec::new();
    loop {
        match download.next_part().await {
            Ok(Some(part)) => {
                service.count_received(part.len() as u64);
                if (body.len() + part.len()) as u64 > job.limit {
                    return Fetched::TooLarge;
                }
                body.extend_from_slice(&part);
            }
            Ok(None) => break,
            Err(error) => return judge(&error),
        }
    }
    if let MediaSource::Encrypted(file) = &job.source {
        // Kept as the homeserver sent it, so its hash is checked now.
        let actual = Sha256::digest(&body);
        let matches = matches!(
            file.hashes.get(&EncryptedFileHashAlgorithm::Sha256),
            Some(EncryptedFileHash::Sha256(expected)) if expected.as_inner() == actual.as_slice()
        );
        if !matches {
            return Fetched::Refused;
        }
    }
    Fetched::Body(body)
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

async fn finish(
    service: &Arc<Service>,
    homeserver: &Arc<Homeserver>,
    account: &str,
    mut job: Job,
    fetched: Fetched,
    thumbs: &mut Vec<Job>,
    full: &mut Vec<Job>,
) {
    match fetched {
        Fetched::Body(body) => {
            service.record(homeserver, Outcome::Answered);
            let meta = Meta {
                pool: job.pool,
                account: account.to_owned(),
                room_id: job.room_id.to_string(),
                event_id: job.event_id.to_string(),
                sender: job.sender.to_string(),
                mxc: job.mxc().to_string(),
                format: job.format(),
                encrypted: matches!(job.source, MediaSource::Encrypted(_)),
                event_ts: job.event_ts,
                weight: job.weight,
            };
            let store = service.store().clone();
            let put = blocking(move || store.put(&meta, &body, now_ms())).await;
            if put == Some(Put::TooLarge) {
                tracing::debug!(event = %job.event_id, "too large for its pool");
            }
        }
        Fetched::TooLarge | Fetched::Refused => {
            service.record(homeserver, Outcome::Answered);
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
            }
        }
    }
}

/// Listens to sync for the media to fetch, and for what deletes it.
fn listen(
    client: &Client,
    service: &Arc<Service>,
    account: &str,
    heard: mpsc::UnboundedSender<Heard>,
) -> Vec<EventHandlerHandle> {
    let me = client.user_id().map(ToOwned::to_owned);
    let messages = {
        let (heard, service, account, me) = (
            heard.clone(),
            service.clone(),
            account.to_owned(),
            me.clone(),
        );
        client.add_event_handler(move |event: OriginalSyncRoomMessageEvent, room: Room| {
            let (heard, service, account, me) =
                (heard.clone(), service.clone(), account.clone(), me.clone());
            async move {
                let settings = service.settings();
                if !settings.enabled || Some(&event.sender) == me.as_ref() {
                    return;
                }
                let Some(weight) =
                    eligible(&room, &event.sender, &service, &account, &settings).await
                else {
                    return;
                };
                let base = Base {
                    room_id: room.room_id().to_owned(),
                    event_id: event.event_id.clone(),
                    sender: event.sender.clone(),
                    event_ts: u64::from(event.origin_server_ts.get()),
                    weight,
                };
                let jobs = match &event.content.msgtype {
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
                if !jobs.is_empty() {
                    let _ = heard.send(Heard::Jobs(jobs));
                }
            }
        })
    };
    let stickers = {
        let (heard, service, account, me) = (
            heard.clone(),
            service.clone(),
            account.to_owned(),
            me.clone(),
        );
        client.add_event_handler(move |event: OriginalSyncStickerEvent, room: Room| {
            let (heard, service, account, me) =
                (heard.clone(), service.clone(), account.clone(), me.clone());
            async move {
                let settings = service.settings();
                if !settings.enabled || Some(&event.sender) == me.as_ref() {
                    return;
                }
                let Some(weight) =
                    eligible(&room, &event.sender, &service, &account, &settings).await
                else {
                    return;
                };
                let base = Base {
                    room_id: room.room_id().to_owned(),
                    event_id: event.event_id.clone(),
                    sender: event.sender.clone(),
                    event_ts: u64::from(event.origin_server_ts.get()),
                    weight,
                };
                let limit = settings.picture_limit.unwrap_or(u64::MAX);
                let job = base.job(
                    Pool::Full,
                    event.content.source.clone().into(),
                    None,
                    event.content.info.size.map(u64::from),
                    limit,
                );
                let _ = heard.send(Heard::Jobs(vec![job]));
            }
        })
    };
    let redactions = {
        let heard = heard.clone();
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
    vec![messages, stickers, redactions, membership]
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
            source,
            thumbnail,
            declared,
            limit,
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
        // make one.
        (None, MediaSource::Encrypted(_)) => {}
    }
    jobs.push(base.job(
        Pool::Full,
        source.clone(),
        None,
        declared,
        settings.picture_limit.unwrap_or(u64::MAX),
    ));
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
    if room.state() != RoomState::Joined {
        return None;
    }
    if room.client().is_user_ignored(sender).await {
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
}
