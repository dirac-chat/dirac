//! The gaps in what a timeline has loaded: messages a sync left out.
//!
//! A room, or a thread, that is shown while a sync skips part of the room's
//! history (the device was off, or cut off for longer than a sync reaches)
//! keeps the events it had loaded, with a gap between them and the sync's (see
//! `RoomEventCache::hold` and `ThreadEventCache::hold`). A back-pagination goes
//! on from the oldest loaded event and does not reach what a gap left out. The
//! newest gap is filled by itself; the others are marked, and filled as their
//! row comes into view.
//!
//! A gap of a room is messages missing for certain. A gap of a thread says only
//! that the sync skipped part of the room: whether that held replies is known
//! once the homeserver is asked.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use dirac_protocol::{BackendError, timeline::Focus};
use futures_util::StreamExt;
use matrix_sdk::{
    Client, RoomState,
    event_cache::{GapFill, InnerGap, RoomEventCache, ThreadEventCache},
    executor::{AbortOnDrop, spawn},
    ruma::{EventId, OwnedRoomId, RoomId, time::Instant},
    sleep::sleep,
};
use matrix_sdk_base::{RoomInfoNotableUpdate, RoomInfoNotableUpdateReasons};
use matrix_sdk_ui::timeline::TimelineItem as SdkItem;
use tokio::sync::{
    Notify,
    broadcast::{self, error::RecvError},
};

use super::warm::SCREENFUL;
use crate::{
    error::{Context, Result, passes, refuses},
    util::BoxStream,
};

/// Tells the timeline streams of a room whose gaps changed without a row
/// changing to mark them again.
#[derive(Clone)]
pub(super) struct GapsChanged(broadcast::Sender<OwnedRoomId>);

impl Default for GapsChanged {
    fn default() -> Self {
        Self(broadcast::channel(16).0)
    }
}

impl std::ops::Deref for GapsChanged {
    type Target = broadcast::Sender<OwnedRoomId>;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// What can have gaps: a room's own timeline, or a thread.
#[derive(Clone)]
pub(super) enum Gapped {
    Room(RoomEventCache),
    Thread(ThreadEventCache),
}

impl Gapped {
    fn room_id(&self) -> &RoomId {
        match self {
            Self::Room(cache) => cache.room_id(),
            Self::Thread(cache) => cache.room_id(),
        }
    }

    /// The gaps after loaded events, oldest first.
    pub(super) async fn inner_gaps(&self) -> Result<Vec<InnerGap>> {
        match self {
            Self::Room(cache) => cache.inner_gaps().await,
            Self::Thread(cache) => cache.inner_gaps().await,
        }
        .context("reading the gaps")
    }

    async fn fill_gap(&self, token: &str, count: u16) -> Result<GapFill> {
        match self {
            Self::Room(cache) => cache.pagination().fill_gap(token, count).await,
            Self::Thread(cache) => cache.pagination().fill_gap(token, count).await,
        }
        .context("loading the missing messages")
    }

    /// Fills the gap nearest before `event_id`, or with none the one after the
    /// newest loaded event, by one page. Returns whether none is there any
    /// more.
    pub(super) async fn fill_at(&self, event_id: Option<&EventId>, count: u16) -> Result<bool> {
        // Another fill of the same gap (the one that fills the newest by
        // itself, see `fill_newest_gap`) may have replaced it while this one
        // waited for its page: this one then finds no gap, though a narrower
        // one may still be there. Asked again from that one.
        for _ in 0..NEWEST_GAP_FILLS {
            let gaps = self.inner_gaps().await?;
            let gap = gaps.iter().rev().find(|gap| match event_id {
                Some(event_id) => gap.events_after.iter().any(|after| after == event_id),
                None => gap.events_after.is_empty(),
            });
            let Some(gap) = gap else {
                return Ok(true);
            };
            match self.fill_gap(&gap.token, count).await? {
                GapFill::NoGap => {}
                filled => return Ok(filled == GapFill::Closed),
            }
        }
        Ok(true)
    }
}

/// The items around the gaps, by item ID.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Gaps {
    /// Marked `gapBefore`.
    before: HashSet<String>,
    /// Marked `gapAfter`.
    after: Option<String>,
}

impl Gaps {
    /// Whether a gap is right before the item, and right after it.
    pub(super) fn around(&self, item_id: &str) -> (bool, bool) {
        (
            self.before.contains(item_id),
            self.after.as_deref() == Some(item_id),
        )
    }
}

/// The items to mark: for each gap between the loaded events, the first item
/// after it, as the timeline shows them in the order of the loaded events; for
/// a gap of a thread after all of them, the last item that came from the
/// homeserver. Such a gap of a room has no mark: there it is filled without one
/// (see `Filler`).
pub(super) fn marked_gaps(
    items: &eyeball_im::Vector<Arc<SdkItem>>,
    inner: &[InnerGap],
    in_thread: bool,
) -> Gaps {
    let mut gaps = Gaps::default();
    for gap in inner {
        if gap.events_after.is_empty() {
            gaps.after = items
                .iter()
                .rev()
                .filter(|_| in_thread)
                .find(|item| item.as_event().is_some_and(|event| !event.is_local_echo()))
                .map(|item| item.unique_id().0.clone());
            continue;
        }
        let after: HashSet<&EventId> = gap.events_after.iter().map(|id| &**id).collect();
        gaps.before.extend(
            items
                .iter()
                .find(|item| {
                    item.as_event()
                        .and_then(|event| event.event_id())
                        .is_some_and(|id| after.contains(id))
                })
                .map(|item| item.unique_id().0.clone()),
        );
    }
    gaps
}

/// How many fills `fill_newest_gap` makes at most in one go.
const NEWEST_GAP_FILLS: usize = 8;

/// Fills the newest gap between the loaded events until `count` events after
/// it are loaded, or it is gone. What was written while the device was off is
/// right above the newest events, where the room opens. The gap can also be
/// after every loaded event, when the sync brought none of what it skipped
/// (the homeserver leaves out what an ignored user wrote last, and no sync
/// tells of a thread it skipped).
pub(super) async fn fill_newest_gap(
    gapped: &Gapped,
    count: usize,
    gaps_changed: &GapsChanged,
) -> Result<()> {
    let batch = u16::try_from(count).unwrap_or(u16::MAX).max(1);
    for _ in 0..NEWEST_GAP_FILLS {
        let gaps = gapped.inner_gaps().await?;
        let Some(newest) = gaps.last() else {
            return Ok(());
        };
        if newest.events_after.len() >= count {
            return Ok(());
        }
        // `NoGap` when another fill (the UI's, another reader's) changed it
        // meanwhile: the gaps are read again.
        gapped.fill_gap(&newest.token, batch).await?;
        let _ = gaps_changed.send(gapped.room_id().to_owned());
    }
    Ok(())
}

/// The shortest and the longest wait before what failed is tried again.
const RETRY_WAITS: (Duration, Duration) = (Duration::from_secs(1), Duration::from_secs(60));

/// How long at most a wait sleeps in one piece: the UI takes a command that
/// does not stir for a minute for stuck (`Beat`).
const STIR_EVERY: Duration = Duration::from_secs(20);

async fn pause(mut wait: Duration) {
    while !wait.is_zero() {
        let piece = wait.min(STIR_EVERY);
        sleep(piece).await;
        wait -= piece;
    }
}

/// The waits between the tries of what keeps failing: longer each time, over
/// as soon as the homeserver is reached again, and never shorter than it asked
/// for or than the last try ran.
pub(super) struct Retry {
    /// `Active::reached`, and what it said last.
    reached: BoxStream<bool>,
    was_reached: bool,
    next: Duration,
}

impl Retry {
    pub(super) fn new(reached: BoxStream<bool>) -> Self {
        Self {
            reached,
            was_reached: true,
            next: RETRY_WAITS.0,
        }
    }

    /// It worked: the waits begin anew.
    fn reset(&mut self) {
        self.next = RETRY_WAITS.0;
    }

    /// Waits until what failed with `error`, asked for at `asked`, is to be
    /// tried again: at least as long as it ran, as the homeserver may still be
    /// at work on it.
    async fn wait(&mut self, error: &BackendError, asked: Instant) {
        let ran = Instant::now().saturating_duration_since(asked);
        let least = ran.min(RETRY_WAITS.1);
        let wait = self.next.max(least);
        self.next = (self.next * 2).min(RETRY_WAITS.1);
        let asked = error.matrix.as_ref().and_then(|m| m.retry_after_ms);
        if let Some(asked) = asked {
            return pause(wait.max(Duration::from_millis(asked.into()))).await;
        }
        tokio::select! {
            () = pause(wait) => {}
            ((), ()) = async { tokio::join!(self.returned(), pause(least)) } => self.reset(),
        }
    }

    /// Waits until the homeserver is reached again after it was not.
    async fn returned(&mut self) {
        while let Some(reached) = self.reached.next().await {
            if reached && !std::mem::replace(&mut self.was_reached, reached) {
                return;
            }
            self.was_reached = reached;
        }
        std::future::pending().await
    }
}

/// Tells when to ask the homeserver again what it refused to say of a room:
/// once the account joined the room anew.
pub(super) struct Rejoin {
    client: Client,
    room_id: OwnedRoomId,
    updates: broadcast::Receiver<RoomInfoNotableUpdate>,
}

impl Rejoin {
    pub(super) fn new(client: &Client, room_id: &RoomId) -> Self {
        Self {
            client: client.clone(),
            room_id: room_id.to_owned(),
            updates: client.room_info_notable_update_receiver(),
        }
    }

    /// It is asked now: a join from here on may change the answer.
    pub(super) fn asking(&mut self) {
        self.updates = self.updates.resubscribe();
    }

    /// Waits for a join since it was asked.
    pub(super) async fn joined(&mut self) {
        let joined = || {
            let room = self.client.get_room(&self.room_id);
            room.is_some_and(|room| room.state() == RoomState::Joined)
        };
        loop {
            match self.updates.recv().await {
                Ok(update) => {
                    let membership = RoomInfoNotableUpdateReasons::MEMBERSHIP;
                    if update.room_id == self.room_id
                        && update.reasons.contains(membership)
                        && joined()
                    {
                        return;
                    }
                }
                // It may have been among what was missed.
                Err(RecvError::Lagged(_)) if joined() => return,
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => std::future::pending().await,
            }
        }
    }
}

/// The timelines shown, by room and focus, and how often.
#[derive(Clone, Default)]
pub(super) struct Shown(Arc<Mutex<HashMap<(OwnedRoomId, Focus), usize>>>);

/// Counts a timeline as shown until it is dropped.
pub(super) struct Showing(Shown, (OwnedRoomId, Focus));

impl Shown {
    pub(super) fn show(&self, room_id: &RoomId, focus: &Focus) -> Showing {
        let key = (room_id.to_owned(), focus.clone());
        *self.0.lock().unwrap().entry(key.clone()).or_default() += 1;
        Showing(self.clone(), key)
    }

    fn is_shown(&self, room_id: &RoomId, focus: &Focus) -> bool {
        let key = (room_id.to_owned(), focus.clone());
        self.0.lock().unwrap().contains_key(&key)
    }
}

impl Drop for Showing {
    fn drop(&mut self) {
        let mut shown = self.0.0.lock().unwrap();
        if let Some(count) = shown.get_mut(&self.1) {
            *count -= 1;
            if *count == 0 {
                shown.remove(&self.1);
            }
        }
    }
}

/// `Gapped::fill_at` for the timeline with this focus, tried again by itself
/// for as long as that is shown and only the moment stands against it
/// ([`passes`]): the row that marks the gap says meanwhile that its messages
/// are loading. Fails with what the homeserver means to stand by.
pub(super) async fn fill_until_answered(
    gapped: &Gapped,
    event_id: Option<&EventId>,
    count: u16,
    mut retry: Retry,
    (shown, focus): (&Shown, &Focus),
) -> Result<bool> {
    loop {
        let asked = Instant::now();
        let error = match gapped.fill_at(event_id, count).await {
            Ok(closed) => return Ok(closed),
            Err(error) if passes(&error) => error,
            Err(error) => return Err(error),
        };
        tracing::debug!(
            room = %gapped.room_id(), %error.message,
            "could not fill a gap; trying again"
        );
        retry.wait(&error, asked).await;
        if !shown.is_shown(gapped.room_id(), focus) {
            return Ok(false);
        }
    }
}

/// How long a gap of a thread that is being filled goes unmarked: most are
/// found to hold no reply within it, and a row that comes and goes would move
/// the others for nothing.
const UNMARKED: Duration = Duration::from_secs(1);

/// Fills the newest gap of a shown timeline by itself, while the view is short
/// of a screenful after it: what was written while the device was off shows
/// without a scroll. Tries again until it is done, or the homeserver refuses
/// it ([`Rejoin`]).
pub(super) struct Filler {
    client: Client,
    gapped: Option<Gapped>,
    gaps_changed: GapsChanged,
    /// The task, and whether it is asking the homeserver: it goes on with the
    /// newest gap there is by itself.
    filling: Option<(AbortOnDrop<()>, Arc<AtomicBool>)>,
    /// The gap the task was started for.
    from: Option<String>,
    /// A gap that is not marked yet, and until when.
    unmarked: Option<(String, Instant)>,
}

impl Filler {
    pub(super) fn new(client: &Client, gapped: Option<Gapped>, gaps_changed: GapsChanged) -> Self {
        Self {
            client: client.clone(),
            gapped,
            gaps_changed,
            filling: None,
            from: None,
            unmarked: None,
        }
    }

    /// Fills the newest of these gaps, unless it is already seen to.
    /// `reached` is `Active::reached`.
    pub(super) fn follow(&mut self, inner: &[InnerGap], reached: impl Fn() -> BoxStream<bool>) {
        let Some(gapped) = &self.gapped else {
            return;
        };
        let Some(newest) = inner
            .last()
            .filter(|gap| gap.events_after.len() < usize::from(SCREENFUL))
        else {
            return;
        };
        if self.from.as_ref() == Some(&newest.token) {
            return;
        }
        if let Some((_, asking)) = &self.filling
            && asking.load(Ordering::SeqCst)
        {
            return;
        }
        self.from = Some(newest.token.clone());
        if matches!(gapped, Gapped::Thread(_)) {
            self.unmarked = Some((newest.token.clone(), Instant::now() + UNMARKED));
        }
        let asking = Arc::new(AtomicBool::new(true));
        let gapped = gapped.clone();
        let gaps_changed = self.gaps_changed.clone();
        let asks = asking.clone();
        let mut retry = Retry::new(reached());
        let mut rejoin = Rejoin::new(&self.client, gapped.room_id());
        let task = spawn(async move {
            let mut asked = Instant::now();
            while let Err(error) =
                fill_newest_gap(&gapped, usize::from(SCREENFUL), &gaps_changed).await
            {
                asks.store(false, Ordering::SeqCst);
                let refused = refuses(&error);
                tracing::debug!(
                    room = %gapped.room_id(), %error.message, refused,
                    "could not fill the newest gap"
                );
                if refused {
                    rejoin.joined().await;
                } else {
                    retry.wait(&error, asked).await;
                }
                asks.store(true, Ordering::SeqCst);
                asked = Instant::now();
                rejoin.asking();
            }
            asks.store(false, Ordering::SeqCst);
        });
        self.filling = Some((AbortOnDrop::new(task), asking));
    }

    /// The items to mark for these gaps, but for one that may yet turn out to
    /// hold nothing.
    pub(super) fn marks(
        &self,
        items: &eyeball_im::Vector<Arc<SdkItem>>,
        inner: &[InnerGap],
    ) -> Gaps {
        let marked: Vec<InnerGap> = inner
            .iter()
            .filter(|gap| {
                self.unmarked
                    .as_ref()
                    .is_none_or(|(token, _)| *token != gap.token)
            })
            .cloned()
            .collect();
        marked_gaps(
            items,
            &marked,
            matches!(self.gapped, Some(Gapped::Thread(_))),
        )
    }

    /// Waits until a gap left unmarked is to be marked, as it is not filled
    /// yet.
    pub(super) async fn taking_long(&mut self) {
        match &self.unmarked {
            Some((_, until)) => {
                sleep(until.saturating_duration_since(Instant::now())).await;
                self.unmarked = None;
            }
            None => std::future::pending().await,
        }
    }
}

/// Keeps what a room shows of before a sync that skipped part of it right, while
/// the room is shown: the homeserver is asked what was deleted there, which
/// nothing that came tells of, and for the summaries of the room's threads
/// (their counts and latest replies). See `EventCache::read_skipped_deletions`
/// and `EventCache::refresh_thread_summaries`.
pub(super) struct CatchUp {
    wake: Arc<Notify>,
    _task: AbortOnDrop<()>,
}

impl CatchUp {
    pub(super) fn start(client: &Client, room_id: &RoomId, mut retry: Retry) -> Self {
        let wake = Arc::new(Notify::new());
        let woken = wake.clone();
        let client = client.clone();
        let room_id = room_id.to_owned();
        let task = spawn(async move {
            let Some(event_cache) = client.event_cache() else {
                return;
            };
            let mut reached = None;
            let mut rejoin = Rejoin::new(&client, &room_id);
            // What the homeserver refused is not asked for again; the other is.
            let (mut unread, mut uncounted) = (false, false);
            loop {
                loop {
                    let asked = Instant::now();
                    if !unread && !uncounted {
                        rejoin.asking();
                    }
                    // What was deleted first: the homeserver's counts are
                    // without it.
                    let read = match unread {
                        true => Ok(false),
                        false => event_cache
                            .read_skipped_deletions(&room_id, &mut reached)
                            .await
                            .context("reading what was deleted"),
                    };
                    let counted = match uncounted {
                        true => Ok(false),
                        false => event_cache
                            .refresh_thread_summaries(&room_id)
                            .await
                            .context("counting the threads' replies"),
                    };
                    unread |= read.as_ref().is_err_and(refuses);
                    uncounted |= counted.as_ref().is_err_and(refuses);
                    let passing = [read, counted]
                        .into_iter()
                        .filter_map(Result::err)
                        .inspect(|error| {
                            tracing::debug!(
                                room = %room_id, %error.message,
                                "could not catch up with what a sync skipped"
                            );
                        })
                        .find(|error| !refuses(error));
                    let Some(error) = passing else {
                        break;
                    };
                    retry.wait(&error, asked).await;
                }
                retry.reset();
                tokio::select! {
                    () = woken.notified() => {}
                    () = rejoin.joined(), if unread || uncounted => {
                        (unread, uncounted) = (false, false);
                    }
                }
            }
        });
        Self {
            wake,
            _task: AbortOnDrop::new(task),
        }
    }

    /// A sync came: it may have skipped part of the room.
    pub(super) fn wake(&self) {
        self.wake.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        ThreadingSupport,
        config::SyncSettings,
        ruma::{event_id, room_id},
        test_utils::{
            mocks::MatrixMockServer,
            wiremock::{
                Mock, ResponseTemplate,
                matchers::{method, path_regex, query_param},
            },
        },
    };
    use matrix_sdk_ui::timeline::{Timeline, TimelineBuilder, TimelineFocus};
    use serde_json::{Value, json};

    use super::*;

    /// `Active::reached` of an account whose connection never goes.
    fn always_reached() -> BoxStream<bool> {
        let now = futures_util::stream::once(std::future::ready(true));
        crate::util::boxed(now.chain(futures_util::stream::pending()))
    }

    fn message(event_id: &str, in_thread: bool) -> Value {
        let mut content = json!({ "msgtype": "m.text", "body": event_id });
        if in_thread {
            content["m.relates_to"] = json!({ "rel_type": "m.thread", "event_id": "$root" });
        }
        json!({
            "type": "m.room.message", "sender": "@friend:example.org",
            "event_id": event_id, "origin_server_ts": 1, "content": content,
        })
    }

    /// An open thread that holds two replies, and the room.
    struct Open {
        server: MatrixMockServer,
        client: Client,
        thread: ThreadEventCache,
        timeline: Timeline,
        _hold: matrix_sdk::event_cache::EventCacheHold,
    }

    impl Open {
        async fn new() -> Self {
            let server = MatrixMockServer::new().await;
            let client = server
                .client_builder()
                .on_builder(|builder| {
                    builder.with_threading_support(ThreadingSupport::Enabled {
                        with_subscriptions: false,
                    })
                })
                .build()
                .await;
            let room_id = room_id!("!room:example.org");
            let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
            let held = vec![
                message("$root", false),
                message("$1", true),
                message("$2", true),
            ];
            sync(&server, &client, None, held).await;
            let (thread, _handles) = client
                .event_cache()
                .unwrap()
                .thread(room_id, event_id!("$root"))
                .await
                .unwrap();
            let hold = thread.hold().await.unwrap();
            let timeline = TimelineBuilder::new(&room)
                .with_focus(TimelineFocus::Thread {
                    thread_id: event_id!("$root").to_owned(),
                })
                .build()
                .await
                .unwrap();
            Self {
                server,
                client,
                thread,
                timeline,
                _hold: hold,
            }
        }

        async fn sync(&self, gap: &str, events: Vec<Value>) {
            sync(&self.server, &self.client, Some(gap), events).await;
        }

        /// One answer of the homeserver about the thread before `from`,
        /// newest first.
        async fn relations(&self, from: &str, answer: ResponseTemplate) {
            Mock::given(method("GET"))
                .and(path_regex("/relations/"))
                .and(query_param("from", from))
                .respond_with(answer)
                .up_to_n_times(1)
                .mount(self.server.server())
                .await;
        }

        /// How many requests about this the homeserver got.
        async fn asked(&self, what: &str) -> usize {
            let requests = self.server.server().received_requests().await.unwrap();
            requests
                .iter()
                .filter(|request| request.url.path().contains(what))
                .count()
        }

        /// The account joins the room anew.
        async fn rejoin(&self) {
            let room = self.client.get_room(room_id!("!room:example.org")).unwrap();
            room.update_room_info(|info| (info, RoomInfoNotableUpdateReasons::MEMBERSHIP))
                .await;
        }

        fn filler(&self) -> Filler {
            Filler::new(
                &self.client,
                Some(Gapped::Thread(self.thread.clone())),
                GapsChanged::default(),
            )
        }

        async fn gaps(&self) -> Vec<InnerGap> {
            self.thread.inner_gaps().await.unwrap()
        }

        /// The events marked as having a gap before and after them.
        async fn marked(&self, filler: &Filler) -> Vec<(String, bool, bool)> {
            let items = self.timeline.items().await;
            let gaps = filler.marks(&items, &self.gaps().await);
            items
                .iter()
                .filter_map(|item| {
                    let (before, after) = gaps.around(&item.unique_id().0);
                    let id = item.as_event()?.event_id()?.to_string();
                    (before || after).then_some((id, before, after))
                })
                .collect()
        }

        async fn held(&self) -> Vec<String> {
            let (events, _) = self.thread.subscribe().await.unwrap();
            events
                .iter()
                .filter_map(|event| event.event_id().map(ToString::to_string))
                .collect()
        }
    }

    async fn sync(
        server: &MatrixMockServer,
        client: &Client,
        gap: Option<&str>,
        events: Vec<Value>,
    ) {
        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": gap.unwrap_or("first"),
                "rooms": { "join": { "!room:example.org": { "timeline": {
                    "events": events, "limited": gap.is_some(), "prev_batch": gap,
                } } } },
            }))
            .mock_once()
            .mount()
            .await;
        client.sync_once(SyncSettings::default()).await.unwrap();
    }

    fn page(events: &[&str], next: Option<&str>) -> ResponseTemplate {
        let chunk: Vec<Value> = events.iter().map(|id| message(id, true)).collect();
        ResponseTemplate::new(200).set_body_json(json!({ "chunk": chunk, "next_batch": next }))
    }

    async fn until<F: Future<Output = bool>>(what: &str, mut holds: impl FnMut() -> F) {
        for _ in 0..500 {
            if holds().await {
                return;
            }
            sleep(Duration::from_millis(10)).await;
        }
        panic!("never: {what}");
    }

    /// A sync that brought nothing of the thread leaves a gap after its newest
    /// reply: filled by itself, down to the replies held before.
    #[tokio::test]
    async fn a_skipped_part_of_an_open_thread_is_filled_by_itself() {
        let open = Open::new().await;
        open.sync("gap", vec![message("$m", false)]).await;
        let gaps = open.gaps().await;
        assert_eq!(gaps.len(), 1);
        assert!(gaps[0].events_after.is_empty());

        open.relations("gap", page(&["$6", "$5"], Some("more")))
            .await;
        open.relations("more", page(&["$4", "$3", "$2", "$1"], Some("start")))
            .await;
        let mut filler = open.filler();
        filler.follow(&gaps, always_reached);
        until("the gap is gone", async || open.gaps().await.is_empty()).await;
        assert_eq!(open.held().await, ["$1", "$2", "$3", "$4", "$5", "$6"]);
        assert!(open.marked(&filler).await.is_empty());
    }

    /// A gap that stays, as the homeserver does not answer, is marked where
    /// the replies are missing, but not at once; it is asked for again.
    #[tokio::test]
    async fn a_gap_is_marked_once_it_takes_long_and_asked_for_again() {
        let open = Open::new().await;
        open.sync("gap", vec![message("$m", false)]).await;
        open.relations(
            "gap",
            ResponseTemplate::new(429)
                .set_body_json(json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "not now" })),
        )
        .await;
        open.relations(
            "gap",
            page(&["$3", "$2"], None).set_delay(Duration::from_secs(1)),
        )
        .await;

        let mut filler = open.filler();
        filler.follow(&open.gaps().await, always_reached);
        assert!(open.marked(&filler).await.is_empty(), "not marked at once");
        filler.taking_long().await;
        assert_eq!(open.marked(&filler).await, [("$2".to_owned(), false, true)]);
        assert_eq!(open.held().await, ["$1", "$2"], "nothing went");

        until("the gap is gone", async || open.gaps().await.is_empty()).await;
        assert_eq!(open.held().await, ["$1", "$2", "$3"]);
        assert!(open.marked(&filler).await.is_empty());
    }

    fn refusal() -> ResponseTemplate {
        ResponseTemplate::new(403)
            .set_body_json(json!({ "errcode": "M_FORBIDDEN", "error": "not for you" }))
    }

    /// A gap the homeserver refuses to fill stays marked, and is not asked for
    /// again until the account joined the room anew.
    #[tokio::test]
    async fn a_refused_gap_is_asked_for_again_after_a_new_join() {
        let open = Open::new().await;
        open.sync("gap", vec![message("$m", false)]).await;
        open.relations("gap", refusal()).await;
        open.relations("gap", page(&["$3", "$2"], None)).await;

        let mut filler = open.filler();
        filler.follow(&open.gaps().await, always_reached);
        filler.taking_long().await;
        sleep(RETRY_WAITS.0 * 2).await;
        assert_eq!(open.asked("/relations/").await, 1);
        assert_eq!(open.marked(&filler).await, [("$2".to_owned(), false, true)]);

        open.rejoin().await;
        until("the gap is gone", async || open.gaps().await.is_empty()).await;
        assert_eq!(open.held().await, ["$1", "$2", "$3"]);
    }

    /// Where the homeserver refuses to list a room's threads, it is not asked
    /// again until the account joined the room anew; what was deleted is read
    /// all the same.
    #[tokio::test]
    async fn refused_threads_are_not_asked_for_with_every_gap() {
        let open = Open::new().await;
        let answers = async |path: &str, answer: ResponseTemplate| {
            Mock::given(method("GET"))
                .and(path_regex(path))
                .respond_with(answer)
                .mount(open.server.server())
                .await;
        };
        answers("/threads", refusal()).await;
        let unknown = json!({ "errcode": "M_NOT_FOUND", "error": "no such event" });
        answers(
            "/context/",
            ResponseTemplate::new(404).set_body_json(unknown),
        )
        .await;
        let nothing = json!({ "start": "gap", "chunk": [] });
        answers(
            "/messages",
            ResponseTemplate::new(200).set_body_json(nothing),
        )
        .await;

        open.sync("gap", vec![message("$m", false)]).await;
        let room_id = room_id!("!room:example.org");
        let catch_up = CatchUp::start(&open.client, room_id, Retry::new(always_reached()));
        until("the threads are asked for", async || {
            open.asked("/threads").await == 1
        })
        .await;
        sleep(RETRY_WAITS.0 * 2).await;
        assert_eq!(open.asked("/messages").await, 1);
        open.sync("later", vec![message("$n", false)]).await;
        catch_up.wake();
        until("what was deleted is read", async || {
            open.asked("/messages").await == 2
        })
        .await;
        sleep(Duration::from_millis(200)).await;
        assert_eq!(open.asked("/threads").await, 1);

        open.rejoin().await;
        until("the threads are asked for again", async || {
            open.asked("/threads").await == 2
        })
        .await;
    }

    fn limited(retry_after_ms: u32) -> BackendError {
        BackendError {
            code: dirac_protocol::ErrorCode::Matrix,
            message: String::new(),
            matrix: Some(dirac_protocol::MatrixErrorInfo {
                errcode: "M_LIMIT_EXCEEDED".to_owned(),
                status: 429,
                retry_after_ms: Some(retry_after_ms),
            }),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_retry_waits_longer_each_time_and_for_as_long_as_it_was_asked_to() {
        let lost = BackendError::new(dirac_protocol::ErrorCode::Network, "lost");
        let (tell, told) = tokio::sync::mpsc::unbounded_channel();
        let told = futures_util::stream::unfold(told, |mut told| async {
            Some((told.recv().await?, told))
        });
        let mut retry = Retry::new(crate::util::boxed(told));
        let ran_for = async |retry: &mut Retry, error: &BackendError, seconds: u64| {
            let started = tokio::time::Instant::now();
            let asked = Instant::now() - Duration::from_secs(seconds);
            retry.wait(error, asked).await;
            started.elapsed().as_secs()
        };
        let waited = async |retry: &mut Retry, error: &BackendError| ran_for(retry, error, 0).await;
        tell.send(true).unwrap();
        for seconds in [1, 2, 4, 8, 16, 32, 60, 60] {
            assert_eq!(waited(&mut retry, &lost).await, seconds);
        }

        // Reached again: at once, and the waits begin anew.
        tell.send(false).unwrap();
        assert_eq!(waited(&mut retry, &lost).await, 60);
        tell.send(true).unwrap();
        assert_eq!(waited(&mut retry, &lost).await, 0);
        assert_eq!(waited(&mut retry, &lost).await, 1);

        // Never while the homeserver may still be at work on the last one.
        assert_eq!(ran_for(&mut retry, &lost, 30).await, 30);
        tell.send(false).unwrap();
        tell.send(true).unwrap();
        assert_eq!(ran_for(&mut retry, &lost, 30).await, 30);

        // What the homeserver asked for holds, reached again or not.
        tell.send(false).unwrap();
        tell.send(true).unwrap();
        assert_eq!(waited(&mut retry, &limited(90_000)).await, 90);
    }

    /// The user's own look at a gap: what passes is tried again for as long
    /// as the thread is shown, and the homeserver's refusal is told.
    #[tokio::test]
    async fn a_gap_is_tried_again_until_it_is_filled_or_refused() {
        let open = Open::new().await;
        open.sync("gap", vec![message("$5", true), message("$6", true)])
            .await;
        let gapped = Gapped::Thread(open.thread.clone());
        let focus = Focus::Thread {
            root_id: "$root".to_owned(),
        };
        let shown = Shown::default();
        let busy = || ResponseTemplate::new(503).set_body_json(json!({}));
        let fill = async || {
            let retry = Retry::new(always_reached());
            let before = event_id!("$5");
            fill_until_answered(&gapped, Some(before), 20, retry, (&shown, &focus)).await
        };

        // Nobody looks any more: left as it is.
        open.relations("gap", busy()).await;
        assert!(!fill().await.unwrap());
        assert_eq!(open.held().await, ["$1", "$2", "$5", "$6"]);

        let _showing = shown.show(open.thread.room_id(), &focus);
        open.relations(
            "gap",
            ResponseTemplate::new(403)
                .set_body_json(json!({ "errcode": "M_FORBIDDEN", "error": "no" })),
        )
        .await;
        fill().await.expect_err("refused");

        open.relations("gap", busy()).await;
        open.relations("gap", page(&["$4", "$3", "$2"], None)).await;
        assert!(fill().await.unwrap());
        assert_eq!(open.held().await, ["$1", "$2", "$3", "$4", "$5", "$6"]);
    }

    /// With replies of the sync after it, the gap is marked before the first
    /// of them, and filled there.
    #[tokio::test]
    async fn a_gap_before_the_newest_replies_is_marked_and_filled_there() {
        let open = Open::new().await;
        open.sync("gap", vec![message("$5", true), message("$6", true)])
            .await;
        let gaps = open.gaps().await;
        assert_eq!(gaps.len(), 1);
        until("the replies show", async || {
            open.timeline.items().await.iter().any(|item| {
                item.as_event()
                    .and_then(|event| event.event_id())
                    .is_some_and(|id| id == "$6")
            })
        })
        .await;
        assert_eq!(
            open.marked(&open.filler()).await,
            [("$5".to_owned(), true, false)]
        );

        open.relations("gap", page(&["$4", "$3", "$2"], None)).await;
        let gapped = Gapped::Thread(open.thread.clone());
        let before = gaps[0].events_after[0].clone();
        assert!(gapped.fill_at(Some(&before), 20).await.unwrap());
        assert_eq!(open.held().await, ["$1", "$2", "$3", "$4", "$5", "$6"]);
        // Nothing is missing there any more: nothing is asked.
        assert!(gapped.fill_at(Some(&before), 20).await.unwrap());
        assert!(gapped.fill_at(None, 20).await.unwrap());
    }

    /// A thread opened while the room's timeline takes in the summary its root
    /// came with: both are kept, and opening it does not fail.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_thread_opens_while_its_summary_is_taken_in() {
        use matrix_sdk::{deserialized_responses::ThreadSummary, ruma::EventId};

        let dir = std::env::temp_dir().join(format!("dirac-gaps-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let server = MatrixMockServer::new().await;
        let store = dir.clone();
        let client = server
            .client_builder()
            .on_builder(move |builder| {
                builder
                    .with_threading_support(ThreadingSupport::Enabled {
                        with_subscriptions: false,
                    })
                    .sqlite_store(&store, None)
            })
            .build()
            .await;
        let room_id = room_id!("!room:example.org");
        crate::account::fake::sync_joined_room(&server, &client, room_id).await;
        let summary = ThreadSummary {
            num_replies: 7,
            latest_reply: Some(event_id!("$latest").to_owned()),
        };
        for n in 0..200 {
            let root = EventId::parse(format!("$root{n}")).unwrap();
            let (opening, telling) = (client.clone(), client.clone());
            let (opened, told) = (root.clone(), root.clone());
            let summary = summary.clone();
            let open = tokio::spawn(async move {
                opening
                    .event_cache()
                    .unwrap()
                    .thread(room_id!("!room:example.org"), &opened)
                    .await
                    .map(|_| ())
            });
            let tell = tokio::spawn(async move {
                telling
                    .event_cache()
                    .unwrap()
                    .remember_bundled_thread(room_id!("!room:example.org"), &told, &summary)
                    .await
                    .map(|_| ())
            });
            open.await.unwrap().expect("the thread opens");
            tell.await.unwrap().expect("the summary is taken in");
            let info = client
                .event_cache()
                .unwrap()
                .thread_info(room_id, &root)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(info.number_of_replies, 7);
            assert!(info.follows_gaps, "what the open thread stored stays");
        }
        drop(client);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
