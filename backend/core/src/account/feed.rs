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
    ruma::{events::AnySyncTimelineEvent, serde::Raw},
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

/// When this device came to be, as the crypto store recorded it, in
/// milliseconds since the epoch.
pub(super) async fn device_creation(client: &Client) -> Option<u64> {
    let device = client.encryption().get_own_device().await.ok()??;
    Some(device.first_time_seen_ts().get().into())
}

/// Whether an event sent at `ts` was sent before this device existed. While
/// either is unknown it is taken as new.
pub(super) fn is_history(ts: Option<u64>, created: Option<u64>) -> bool {
    matches!((ts, created), (Some(ts), Some(created)) if ts < created)
}

fn sent_at(raw: &Raw<AnySyncTimelineEvent>) -> Option<u64> {
    raw.get_field::<u64>("origin_server_ts").ok().flatten()
}

/// Leaves out of readable events those sent before this device existed.
fn leave_out_history(events: Vec<Value>, created: Option<u64>) -> Vec<Value> {
    events
        .into_iter()
        .filter(|event| !is_history(event["origin_server_ts"].as_u64(), created))
        .collect()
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
        // until then, and events that become readable late are checked again
        // when they are handed over.
        let mut created = device_creation(&self.client).await;

        loop {
            let updates = tokio::select! {
                updates = updates.recv() => match updates {
                    Ok(updates) => updates,
                    // What was missed is not known: whoever keeps an index
                    // finds out from the room's history.
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => return Ok(()),
                },
                Some(mut late) = late_rx.recv() => {
                    if created.is_none() {
                        created = device_creation(&self.client).await;
                    }
                    late.events = leave_out_history(late.events, created);
                    if !late.events.is_empty() {
                        emitter.snap(&Some(late));
                    }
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
                    if is_history(sent_at(event.raw()), created) {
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn what_was_sent_before_the_device_existed_is_history() {
        assert!(is_history(Some(999), Some(1000)));
        assert!(!is_history(Some(1000), Some(1000)));
        assert!(!is_history(Some(1001), Some(1000)));
        // Unknown either way: taken as new.
        assert!(!is_history(None, Some(1000)));
        assert!(!is_history(Some(999), None));
    }

    #[test]
    fn late_events_are_checked_against_the_creation_time() {
        let events = vec![
            json!({ "event_id": "$old", "origin_server_ts": 500 }),
            json!({ "event_id": "$new", "origin_server_ts": 1500 }),
            json!({ "event_id": "$untimed" }),
        ];
        let ids = |events: Vec<Value>| -> Vec<String> {
            events
                .iter()
                .map(|e| e["event_id"].as_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(
            ids(leave_out_history(events.clone(), Some(1000))),
            ["$new", "$untimed"]
        );
        assert_eq!(
            ids(leave_out_history(events, None)),
            ["$old", "$new", "$untimed"]
        );
    }

    #[test]
    fn the_timestamp_is_read_from_the_raw_event() {
        let raw = Raw::<AnySyncTimelineEvent>::from_json_string(
            json!({ "type": "m.room.encrypted", "origin_server_ts": 1234 }).to_string(),
        )
        .unwrap();
        assert_eq!(sent_at(&raw), Some(1234));
    }
}
