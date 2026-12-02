//! The events of encrypted rooms, decrypted, for the search index.
//!
//! The homeserver searches rooms that are not encrypted. For the others the
//! UI keeps an index of its own, and this is where its content comes from:
//! what each sync brings, and the history of a room page by page. Neither
//! opens a timeline.
//!
//! What a sync brings that was sent before this device existed is the
//! room's history, not news: a new device's first sync hands over each
//! room's newest events, and the keys of those come from the backup once
//! the device is verified. The index takes a room's history only from
//! `room.history`, for a room the user picked, so the sync's part leaves
//! such events out.

use std::time::Duration;

use dirac_protocol::events::{History, HistoryParams, RoomEvents};
use matrix_sdk::{
    Client, Room,
    deserialized_responses::TimelineEvent,
    executor::spawn,
    room::MessagesOptions,
    ruma::{MilliSecondsSinceUnixEpoch, events::AnySyncTimelineEvent, serde::Raw},
    sleep::sleep,
};
use serde_json::Value;
use tokio::sync::{broadcast::error::RecvError, mpsc};

use super::Active;
use crate::{
    conn::Emitter,
    error::{Context, Result},
    util::raw_value,
};

const ENCRYPTED: &str = "m.room.encrypted";
/// How often, and how far apart, an event that arrived before its key is
/// tried again.
const KEY_WAIT_TRIES: usize = 10;
const KEY_WAIT_STEP: Duration = Duration::from_secs(1);
/// The most events a page of history asks the homeserver for.
const PAGE_LIMIT: u32 = 100;
/// How long a key that was asked of the backup is given to arrive.
const BACKUP_WAIT: Duration = Duration::from_secs(2);

fn is_sealed(event: &Value) -> bool {
    event["type"] == ENCRYPTED
}

/// The full event as this device reads it, or `None` while it cannot.
fn readable(event: &TimelineEvent) -> Option<Value> {
    raw_value(event.raw()).filter(|event| !is_sealed(event))
}

/// When this device came to be, as the crypto store recorded it.
async fn device_creation(client: &Client) -> Option<MilliSecondsSinceUnixEpoch> {
    let device = client.encryption().get_own_device().await.ok()??;
    Some(device.first_time_seen_ts())
}

/// Whether an event was sent before this device existed. One without a
/// readable timestamp is taken as new.
fn sent_before(event: &TimelineEvent, created: MilliSecondsSinceUnixEpoch) -> bool {
    event
        .raw()
        .get_field::<MilliSecondsSinceUnixEpoch>("origin_server_ts")
        .ok()
        .flatten()
        .is_some_and(|ts| ts < created)
}

/// Tries for a while to read events that arrived before their keys, and
/// hands over the ones it could.
async fn read_late(room: Room, sealed: Vec<Raw<AnySyncTimelineEvent>>) -> Vec<Value> {
    let mut pending = sealed;
    let mut events = Vec::new();
    for _ in 0..KEY_WAIT_TRIES {
        if pending.is_empty() {
            break;
        }
        sleep(KEY_WAIT_STEP).await;
        let mut still_sealed = Vec::new();
        for raw in pending {
            match room.decrypt_event(raw.cast_ref_unchecked(), None).await {
                Ok(event) => match readable(&event) {
                    Some(event) => events.push(event),
                    None => still_sealed.push(raw),
                },
                Err(_) => still_sealed.push(raw),
            }
        }
        pending = still_sealed;
    }
    events
}

impl Active {
    pub(super) async fn room_events_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut updates = self.client.subscribe_to_all_room_updates();
        // Events that became readable after they were delivered come back
        // through here.
        let (late_tx, mut late_rx) = mpsc::unbounded_channel::<RoomEvents>();
        emitter.snap(&None::<RoomEvents>);
        // Unknown until the crypto store has this device: nothing is left out
        // until then.
        let mut created = None;

        loop {
            let updates = tokio::select! {
                updates = updates.recv() => match updates {
                    Ok(updates) => updates,
                    // What was missed is not known: whoever keeps an index
                    // finds out from the room's history.
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => return Ok(()),
                },
                Some(late) = late_rx.recv() => {
                    emitter.snap(&Some(late));
                    continue;
                }
            };

            if created.is_none() {
                created = device_creation(&self.client).await;
            }
            for (room_id, update) in updates.joined {
                let Some(room) = self.client.get_room(&room_id) else {
                    continue;
                };
                if !room.encryption_state().is_encrypted() {
                    continue;
                }
                let mut events = Vec::new();
                let mut sealed = Vec::new();
                for event in &update.timeline.events {
                    if created.is_some_and(|created| sent_before(event, created)) {
                        continue;
                    }
                    match readable(event) {
                        Some(event) => events.push(event),
                        None => sealed.push(event.raw().clone()),
                    }
                }
                if !events.is_empty() || update.timeline.limited {
                    emitter.snap(&Some(RoomEvents {
                        room_id: room_id.to_string(),
                        events,
                        limited: update.timeline.limited,
                        late: false,
                    }));
                }
                if !sealed.is_empty() {
                    let late_tx = late_tx.clone();
                    spawn(async move {
                        let events = read_late(room, sealed).await;
                        if !events.is_empty() {
                            // Nobody listening any more is not an error.
                            let _ = late_tx.send(RoomEvents {
                                room_id: room_id.to_string(),
                                events,
                                limited: false,
                                late: true,
                            });
                        }
                    });
                }
            }
        }
    }

    /// A page of a room's history, straight from the homeserver.
    pub(super) async fn history(&self, params: HistoryParams) -> Result<History> {
        let room = self.room(&params.room_id)?;
        let mut options = MessagesOptions::backward();
        options.from = params.from;
        options.limit = params.limit.clamp(1, PAGE_LIMIT).into();
        let messages = room
            .messages(options)
            .await
            .context("loading the room's history")?;
        let mut events: Vec<(Value, &TimelineEvent)> = messages
            .chunk
            .iter()
            .filter_map(|event| Some((raw_value(event.raw())?, event)))
            .collect();

        // A key this device lacks may be in the account's backup, and the
        // failed attempt has asked for it. One more try a moment later reads
        // what the backup had.
        if events.iter().any(|(event, _)| is_sealed(event))
            && self.client.encryption().backups().are_enabled().await
        {
            sleep(BACKUP_WAIT).await;
            for (event, source) in &mut events {
                if !is_sealed(event) {
                    continue;
                }
                let raw = source.raw();
                if let Ok(read) = room.decrypt_event(raw.cast_ref_unchecked(), None).await
                    && let Some(read) = readable(&read)
                {
                    *event = read;
                }
            }
        }

        Ok(History {
            events: events.into_iter().map(|(event, _)| event).collect(),
            end: messages.end,
        })
    }
}
