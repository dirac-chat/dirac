//! Getting rooms ready before they are opened.
//!
//! Opening a room for the first time in a run reads the room's stored
//! events, and on the web that read is slow enough to be felt. A room whose
//! live timeline is already built opens at once. So the backend builds the
//! timelines of the rooms most likely to be opened: the ones with the latest
//! activity, after startup, and any room the UI says the user is about to
//! open.
//!
//! Readying is the lowest priority there is: one room at a time across all
//! the accounts of the process, each once the page has been quiet for a
//! moment, so that it never holds back a list or a room the user is opening.
//!
//! A built timeline does not stay full by itself. A sync that skips part of
//! a room's history, after the device was off or asleep, leaves the timeline
//! with the newest events only; such a room is paged back again.

use std::{
    cmp::Reverse,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use dirac_protocol::{rooms::WarmParams, timeline::Focus};
use matrix_sdk::{
    Client, RoomState,
    ruma::{OwnedRoomId, time::Instant},
    sleep::sleep,
};
use matrix_sdk_ui::room_list_service::RoomListLoadingState;
use tokio::sync::broadcast::error::RecvError;

use super::Active;
use crate::error::{Context, Result};

/// How many events a ready timeline holds at least, unless the room has
/// fewer: enough to fill the view without asking for more.
pub(super) const SCREENFUL: u16 = 50;
/// How many of the most recently active rooms are readied after startup.
const RECENT_ROOMS: usize = 8;
/// How long a timeline is given to take in a sync that skipped history
/// before it is paged back.
const AFTER_GAP: Duration = Duration::from_millis(500);
/// The shortest and the longest wait before rooms that could not be readied
/// are tried again.
const RETRY_WAITS: (Duration, Duration) = (Duration::from_secs(2), Duration::from_secs(60));
/// How long readying waits at most for the whole room list after its first
/// part.
const LIST_PATIENCE: Duration = Duration::from_secs(15);
/// How long after the user last wrote or sent background work waits: a
/// message is usually sent within seconds of the last keystroke.
const AFTER_FOREGROUND: Duration = Duration::from_secs(5);

use crate::util::now_ms;

/// How long the page must have opened no stream before a room is readied
/// after startup: a list or a room being shown opens its streams together.
const AFTER_PAGE: Duration = Duration::from_millis(1_500);

/// When the page last opened a stream, of any account of this process, in
/// milliseconds since the epoch.
static PAGE_WORK: AtomicU64 = AtomicU64::new(0);

/// Readying after startup, one room at a time across all accounts.
static READYING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Notes that the page opens a stream now: readying after startup waits.
pub(super) fn note_page_work() {
    PAGE_WORK.store(now_ms(), Ordering::Relaxed);
}

/// How much longer readying waits at `now` after the page's work at `last`,
/// having waited since `started`: `quiet` after it, never past
/// `FOREGROUND_DEFER_MAX` after `started`, also when the clock went back.
fn quiet_wait(now: u64, last: u64, started: u64, quiet: Duration) -> Option<Duration> {
    let quiet = u64::try_from(quiet.as_millis()).unwrap_or(u64::MAX);
    let max = u64::try_from(FOREGROUND_DEFER_MAX.as_millis()).unwrap_or(u64::MAX);
    let waited = now.saturating_sub(started);
    if waited >= max || now < started {
        return None;
    }
    let since = now.saturating_sub(last);
    (since < quiet).then(|| Duration::from_millis((quiet - since).min(max - waited)))
}

/// Waits until the page has opened no stream for `AFTER_PAGE`, for
/// `FOREGROUND_DEFER_MAX` at most.
async fn after_page_work() {
    let started = now_ms();
    while let Some(wait) = quiet_wait(
        now_ms(),
        PAGE_WORK.load(Ordering::Relaxed),
        started,
        AFTER_PAGE,
    ) {
        sleep(wait).await;
    }
}

/// How long background work waits at most for foreground work to pause:
/// a user who keeps writing does not hold it back for longer.
const FOREGROUND_DEFER_MAX: Duration = Duration::from_secs(20);

/// How much longer readying waits at `now` after foreground work at `last`,
/// having waited since `started`: never past `FOREGROUND_DEFER_MAX` after
/// `started`, also when the clock went back.
fn foreground_wait(now: u64, last: u64, started: u64) -> Option<Duration> {
    let quiet = u64::try_from(AFTER_FOREGROUND.as_millis()).unwrap_or(u64::MAX);
    let max = u64::try_from(FOREGROUND_DEFER_MAX.as_millis()).unwrap_or(u64::MAX);
    let waited = now.saturating_sub(started);
    if waited >= max || now < started {
        return None;
    }
    let since = now.saturating_sub(last);
    (since < quiet).then(|| Duration::from_millis((quiet - since).min(max - waited)))
}

impl Active {
    /// Notes that the user writes or sends now: readying in the background
    /// steps aside for a while, so that the work for the message, on the
    /// same worker, does not wait behind it.
    pub(super) fn note_foreground(&self) {
        *self.foreground.lock().unwrap() = now_ms();
    }

    /// Waits until the user has not written or sent for `AFTER_FOREGROUND`.
    /// Never for more than `FOREGROUND_DEFER_MAX` in all.
    pub(super) async fn after_foreground(&self) {
        let started = now_ms();
        loop {
            let last = *self.foreground.lock().unwrap();
            match foreground_wait(now_ms(), last, started) {
                Some(wait) => sleep(wait).await,
                None => return,
            }
        }
    }

    /// Builds the room's live timeline and pages it back to a screenful.
    pub(super) async fn warm(&self, params: WarmParams) -> Result<()> {
        let timeline = self
            .timeline(&params.room_id, &Focus::Live, Some(params.show_hidden))
            .await?;
        // A sync that skipped part of the room's history while the room was
        // held left a gap above its newest events: filled first, as the
        // back-pagination below goes on from the oldest loaded event.
        let room = self.room(&params.room_id)?;
        if let Some((cache, _)) = crate::util::room_event_cache(&room).await {
            super::gaps::fill_newest_gap(
                &super::gaps::Gapped::Room(cache),
                usize::from(SCREENFUL),
                &self.timelines.gaps_changed,
            )
            .await?;
        }
        let events = timeline
            .items()
            .await
            .iter()
            .filter(|item| item.as_event().is_some())
            .count();
        if events < usize::from(SCREENFUL) {
            timeline
                .paginate_backwards(SCREENFUL)
                .await
                .context("loading the room's latest events")?;
        }
        Ok(())
    }

    pub(super) async fn warm_quietly(&self, room_id: &str, show_hidden: bool) {
        self.try_warm(room_id, show_hidden).await;
    }

    /// `warm_quietly`, with whether the room is ready.
    async fn try_warm(&self, room_id: &str, show_hidden: bool) -> bool {
        let params = WarmParams {
            room_id: room_id.to_owned(),
            show_hidden,
        };
        let warmed = self.warm(params).await;
        if let Err(error) = &warmed {
            tracing::debug!(room = %room_id, %error.message, "could not ready the room");
        }
        warmed.is_ok()
    }
}

/// The rooms with the latest activity, the newest first, by the homeserver's
/// own order: a room's latest event is worked out only some time after the sync
/// that brought it, and until then has the time of the one before. A room with
/// no known activity comes last.
pub(super) fn recent_rooms(client: &Client, count: usize) -> Vec<OwnedRoomId> {
    let mut rooms = client.joined_rooms();
    rooms.retain(|room| !room.is_space());
    rooms.sort_by_key(|room| Reverse((room.recency_stamp(), room.latest_event_timestamp())));
    rooms
        .iter()
        .take(count)
        .map(|room| room.room_id().to_owned())
        .collect()
}

/// Readies the rooms with the latest activity, one after another, once the
/// room list is there and the sync has settled, and keeps every built live
/// timeline full after that. Readying sooner competes with the sync
/// response that brings the whole list, and holds the list back.
pub(super) async fn warm_task(active: Arc<Active>) {
    let mut loading = active.room_list.loading_state();
    while !matches!(loading.get(), RoomListLoadingState::Loaded { .. }) {
        if loading.next().await.is_none() {
            return;
        }
    }
    let mut updates = active.client.subscribe_to_all_room_updates_shared();
    // The list grows in steps after its first answer, and readying a room
    // subscribes to it, which cancels the request that would grow the list:
    // readying waits for the whole list, or for `LIST_PATIENCE`.
    let room_list_service = active.sync.room_list_service();
    let whole_list = room_list_service.wait_until_all_rooms_fully_loaded();
    let _ = matrix_sdk::timeout::timeout(whole_list, LIST_PATIENCE).await;
    super::ledger::syncs_settled(&active.client).await;

    // The rooms that could not be readied, tried again by themselves: one of
    // them may miss messages that nothing else asks for.
    let mut failed: Vec<(OwnedRoomId, bool)> = Vec::new();
    let mut wait = RETRY_WAITS.0;
    let mut retry_at = None;
    // Only for someone who may open them, not for a sync in the background.
    active.until_in_front().await;
    let rooms = recent_rooms(&active.client, RECENT_ROOMS);
    {
        // All subscribed to in one go: each new subscription ends the sync
        // request under way.
        let _turn = READYING.lock().await;
        after_page_work().await;
        active.after_foreground().await;
        (active.timelines)
            .expect_rooms(rooms.clone(), &*active.sync)
            .await;
    }
    for room_id in rooms {
        // In turn with the other accounts, once the page is quiet.
        let _turn = READYING.lock().await;
        after_page_work().await;
        active.after_foreground().await;
        if !active.try_warm(room_id.as_str(), false).await {
            failed.push((room_id, false));
        }
    }

    // Whom the filters of the search offer first.
    let ready = active.clone();
    active.tasks.spawn_tracked(async move {
        after_page_work().await;
        ready.ready_first_people().await;
    });

    loop {
        if failed.is_empty() {
            retry_at = None;
            wait = RETRY_WAITS.0;
        } else if retry_at.is_none() {
            retry_at = Some(Instant::now() + wait);
        }
        // By the clock, not by the last sync: a busy account's syncs never
        // pause.
        let update = match retry_at {
            None => updates.recv().await,
            Some(at) => {
                let left = at.saturating_duration_since(Instant::now());
                match matrix_sdk::timeout::timeout(updates.recv(), left).await {
                    Ok(update) if Instant::now() < at => update,
                    came => {
                        active.until_in_front().await;
                        for (room_id, show_hidden) in std::mem::take(&mut failed) {
                            let joined = active
                                .client
                                .get_room(&room_id)
                                .is_some_and(|room| room.state() == RoomState::Joined);
                            if !joined {
                                active.timelines.expect_no_more(&room_id);
                                continue;
                            }
                            active.after_foreground().await;
                            if !active.try_warm(room_id.as_str(), show_hidden).await {
                                failed.push((room_id, show_hidden));
                            }
                        }
                        wait = (wait * 2).min(RETRY_WAITS.1);
                        retry_at = (!failed.is_empty()).then(|| Instant::now() + wait);
                        match came {
                            Ok(update) => update,
                            Err(_) => continue,
                        }
                    }
                }
            }
        };
        let gapped: Vec<_> = match update {
            Ok(updates) => updates
                .joined
                .iter()
                .filter(|(_, update)| update.skipped_events())
                .map(|(room_id, _)| room_id.clone())
                .collect(),
            // What was missed may have had gaps anywhere.
            Err(RecvError::Lagged(_)) => active.timelines.live_rooms().await,
            Err(RecvError::Closed) => return,
        };
        if gapped.is_empty() {
            continue;
        }
        sleep(AFTER_GAP).await;
        // A gap a sync in the background left is filled once the app is in
        // front; what comes until then waits in `updates`.
        active.until_in_front().await;
        for room_id in gapped {
            for show_hidden in active.timelines.live_of(&room_id).await {
                active.after_foreground().await;
                let key = (room_id.clone(), show_hidden);
                failed.retain(|other| *other != key);
                if !active.try_warm(room_id.as_str(), show_hidden).await {
                    failed.push(key);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{
        RoomId, UInt, api::client::sync::sync_events::msc4186 as http, serde::Raw,
    };
    use serde_json::json;

    use super::*;

    /// Right after a sync, before the rooms' latest events are known.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_rooms_readied_are_the_newest_of_the_sync_just_taken_in() {
        let (account, active, dir, _log) = crate::account::auth::tests::signed_in(|_| None).await;
        let id = |n: u32| RoomId::parse(format!("!room{n}:example.org")).unwrap();
        let sync = async |rooms: &[(u32, u32)]| {
            let mut response = http::Response::new("1".to_owned());
            for (n, stamp) in rooms {
                let mut room = http::response::Room::new();
                room.bump_stamp = Some(UInt::from(*stamp));
                let message = json!({
                    "type": "m.room.message", "event_id": format!("$at{stamp}"),
                    "sender": "@ann:example.org", "origin_server_ts": stamp,
                    "content": { "msgtype": "m.text", "body": "hello" },
                });
                room.timeline = vec![Raw::new(&message).unwrap().cast_unchecked()];
                response.rooms.insert(id(*n), room);
            }
            active
                .client
                .process_sliding_sync_test_helper(&response, &Default::default())
                .await
                .unwrap();
        };
        let many = u32::try_from(RECENT_ROOMS).unwrap() + 3;
        sync(&(0..many).map(|n| (n, 100 + n)).collect::<Vec<_>>()).await;
        // The three oldest get a message each.
        sync(&[(0, 200), (2, 202), (1, 201)]).await;
        let mut newest = vec![id(2), id(1), id(0)];
        newest.extend((3..many).rev().map(id));
        newest.truncate(RECENT_ROOMS);
        assert_eq!(recent_rooms(&active.client, RECENT_ROOMS), newest);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn readying_waits_after_the_user_wrote_or_sent() {
        let quiet = u64::try_from(AFTER_FOREGROUND.as_millis()).unwrap();
        // Nothing written yet.
        assert_eq!(foreground_wait(10 * quiet, 0, 10 * quiet), None);
        // Just written: the whole pause.
        assert_eq!(foreground_wait(5_000, 5_000, 5_000), Some(AFTER_FOREGROUND));
        // Part way through.
        assert_eq!(
            foreground_wait(5_000 + 1_000, 5_000, 5_000),
            Some(AFTER_FOREGROUND - Duration::from_millis(1_000))
        );
        assert_eq!(foreground_wait(5_000 + quiet, 5_000, 5_000), None);
        // A clock that went back waits the whole pause, not forever.
        assert_eq!(foreground_wait(4_000, 5_000, 4_000), Some(AFTER_FOREGROUND));
    }

    #[test]
    fn readying_waits_for_the_page_to_be_quiet() {
        let quiet = Duration::from_millis(1_500);
        // The page opened nothing yet, or long ago.
        assert_eq!(quiet_wait(100_000, 0, 100_000, quiet), None);
        // Just opened a stream: the whole pause; part way through, the rest.
        assert_eq!(quiet_wait(100_000, 100_000, 100_000, quiet), Some(quiet));
        assert_eq!(
            quiet_wait(100_500, 100_000, 100_000, quiet),
            Some(Duration::from_millis(1_000))
        );
        // A page that keeps opening streams holds it back for a while only.
        let max = u64::try_from(FOREGROUND_DEFER_MAX.as_millis()).unwrap();
        assert_eq!(
            quiet_wait(100_000 + max, 100_000 + max, 100_000, quiet),
            None
        );
        // A clock that went back before the wait started ends it.
        assert_eq!(quiet_wait(99_000, 99_000, 100_000, quiet), None);
    }

    #[test]
    fn a_user_who_keeps_writing_holds_background_work_back_for_a_while_only() {
        let max = u64::try_from(FOREGROUND_DEFER_MAX.as_millis()).unwrap();
        let start = 100_000;
        // Writing again and again: the wait goes on, up to the bound.
        assert_eq!(
            foreground_wait(start + 1_000, start + 1_000, start),
            Some(AFTER_FOREGROUND)
        );
        assert_eq!(
            foreground_wait(start + max - 1_000, start + max - 1_000, start),
            Some(Duration::from_millis(1_000))
        );
        assert_eq!(
            foreground_wait(start + max, start + max, start),
            None,
            "the bound"
        );
        // A clock that went back before the wait started ends it.
        assert_eq!(foreground_wait(start - 10, start - 10, start), None);
    }
}
