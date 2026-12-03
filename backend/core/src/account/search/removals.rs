//! What removes text from the index, kept apart from what adds to it: a
//! redaction, or a room left. Each is held until the index has it, tried
//! again whatever else the index is doing, and kept in the account's state
//! store across a restart.

use std::collections::{HashSet, VecDeque};

use dirac_index::model::{Change, Op};
use matrix_sdk::{ruma::OwnedUserId, sync::RoomUpdates};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{IndexError, SearchIndex, read_event};
use crate::util::raw_value;

/// Where the removals the index does not have yet are kept.
const KEY: &[u8] = b"dirac.search.removals";

/// At most this many removals wait: the index has failed for a long time
/// by then.
pub(super) const HELD: usize = 100_000;

/// Redactions sent to the index in one request.
const BATCH: usize = 1000;

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Removal {
    Redaction {
        room_id: String,
        event_id: String,
    },
    Leave {
        room_id: String,
    },
    /// The account forgot the room: all the index has of it goes.
    Forget {
        room_id: String,
    },
}

impl Removal {
    /// The redaction `change` is, if it is one.
    pub(super) fn of(change: &Change) -> Option<Self> {
        match change {
            Change::Redaction { room_id, event_id } => Some(Self::Redaction {
                room_id: room_id.clone(),
                event_id: event_id.clone(),
            }),
            _ => None,
        }
    }
}

/// The removals waiting, in the order they came.
#[derive(Default)]
pub(super) struct Pending {
    order: VecDeque<Removal>,
    set: HashSet<Removal>,
    /// Some were let go: there were `HELD` already.
    dropped: bool,
}

impl Pending {
    fn hold(&mut self, removal: Removal) -> bool {
        if self.set.contains(&removal) {
            return false;
        }
        if self.order.len() >= HELD {
            self.dropped = true;
            return false;
        }
        self.set.insert(removal.clone());
        self.order.push_back(removal);
        true
    }

    fn drop_done(&mut self, done: &[Removal]) {
        for removal in done {
            self.set.remove(removal);
        }
        let set = &self.set;
        self.order.retain(|removal| set.contains(removal));
    }

    pub(super) fn len(&self) -> usize {
        self.order.len()
    }
}

/// The removal one event stands for, the same for every path a sync's
/// events take: a redaction, or a redacted copy, sealed or not.
pub(super) fn removal_of(room_id: &str, event: &Value, me: &OwnedUserId) -> Option<Removal> {
    read_event(room_id, event, me)
        .as_ref()
        .and_then(Removal::of)
}

/// The removals of one sync: the redactions in every room, and the rooms
/// left, each after its redactions.
pub(super) fn removals_of(updates: &RoomUpdates, me: &OwnedUserId) -> Vec<Removal> {
    let of_events =
        |room_id: &str, events: &[matrix_sdk::deserialized_responses::TimelineEvent]| {
            events
                .iter()
                .filter_map(|event| removal_of(room_id, &raw_value(event.raw())?, me))
                .collect::<Vec<_>>()
        };
    let mut removals = Vec::new();
    for (room_id, update) in &updates.joined {
        removals.extend(of_events(room_id.as_str(), &update.timeline.events));
    }
    for (room_id, update) in &updates.left {
        removals.extend(of_events(room_id.as_str(), &update.timeline.events));
        removals.push(Removal::Leave {
            room_id: room_id.to_string(),
        });
    }
    removals
}

impl SearchIndex {
    /// Holds `removals` until the index has them, and tries them now.
    /// Whether every removal waiting is in the index.
    pub(super) async fn remove(&self, removals: Vec<Removal>) -> bool {
        if matches!(self.transport, super::Transport::None) || removals.is_empty() {
            return self.flush_removals().await;
        }
        let added = {
            let mut picked = self.picked.lock().unwrap();
            let mut pending = self.pending.lock().unwrap();
            let mut added = false;
            for removal in removals {
                // A room left takes nothing more, and its pick goes.
                if let Removal::Leave { room_id } | Removal::Forget { room_id } = &removal {
                    picked.remove(room_id);
                }
                added |= pending.hold(removal);
            }
            added
        };
        if added {
            self.save_removals().await;
        }
        self.flush_removals().await
    }

    /// Records that the account forgets `room_id`, before it does: what
    /// the index has of it goes, after a restart if need be.
    pub(super) async fn record_forget(&self, room_id: &str) {
        let forget = Removal::Forget {
            room_id: room_id.to_owned(),
        };
        let added = self.pending.lock().unwrap().hold(forget);
        if added {
            self.save_removals().await;
        }
    }

    /// Whether `removal` still waits for the index.
    pub(super) fn is_waiting(&self, removal: &Removal) -> bool {
        self.pending.lock().unwrap().set.contains(removal)
    }

    /// The account is in `room_id` again: a departure from before that the
    /// index never took is out of date, as the sync's order says.
    pub(super) async fn rejoined(&self, room_ids: &[String]) {
        let superseded = {
            let mut pending = self.pending.lock().unwrap();
            let gone: Vec<Removal> = room_ids
                .iter()
                .map(|room_id| Removal::Leave {
                    room_id: room_id.clone(),
                })
                .filter(|leave| pending.set.contains(leave))
                .collect();
            pending.drop_done(&gone);
            !gone.is_empty()
        };
        if superseded {
            self.save_removals().await;
        }
    }

    /// Writes the removals waiting to the index, in order; those it takes
    /// stop waiting. Whether none waits any more.
    pub(super) async fn flush_removals(&self) -> bool {
        let _flushing = self.flushing.lock().await;
        let waiting: Vec<Removal> = self.pending.lock().unwrap().order.iter().cloned().collect();
        let mut done = 0;
        let mut failure = None;
        while done < waiting.len() {
            let (op, next) = match &waiting[done] {
                Removal::Leave { room_id } => (
                    Op::Leave {
                        room_id: room_id.clone(),
                        forget: false,
                    },
                    done + 1,
                ),
                Removal::Forget { room_id } => (
                    Op::Leave {
                        room_id: room_id.clone(),
                        forget: true,
                    },
                    done + 1,
                ),
                Removal::Redaction { .. } => {
                    let end = waiting[done..]
                        .iter()
                        .take(BATCH)
                        .position(|removal| !matches!(removal, Removal::Redaction { .. }))
                        .map_or_else(|| (done + BATCH).min(waiting.len()), |at| done + at);
                    let changes = waiting[done..end]
                        .iter()
                        .filter_map(|removal| match removal {
                            Removal::Redaction { room_id, event_id } => Some(Change::Redaction {
                                room_id: room_id.clone(),
                                event_id: event_id.clone(),
                            }),
                            Removal::Leave { .. } | Removal::Forget { .. } => None,
                        })
                        .collect();
                    (Op::Remove { changes }, end)
                }
            };
            let left = match &op {
                Op::Leave { room_id, .. } => Some(room_id.clone()),
                _ => None,
            };
            match self.change(op).await {
                Ok(_) => {
                    if let Some(room_id) = left {
                        self.closed.lock().unwrap().insert(room_id);
                    }
                    done = next;
                }
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            }
        }
        if done > 0 {
            self.pending.lock().unwrap().drop_done(&waiting[..done]);
            self.save_removals().await;
        }
        match failure {
            None => {
                let pending = self.pending.lock().unwrap();
                pending.order.is_empty()
            }
            // There is no index to write to yet: they wait.
            Some(IndexError::Unavailable(_)) => false,
            Some(IndexError::Failed(error)) => {
                tracing::warn!(
                    %error,
                    waiting = waiting.len() - done,
                    "could not remove from the search index; tried again later"
                );
                false
            }
        }
    }

    /// Takes in the removals an earlier run left waiting, ahead of any
    /// since, and tries them.
    pub(super) async fn load_removals(&self) {
        if let Some(client) = &self.store {
            match client.state_store().get_custom_value(KEY).await {
                Ok(Some(value)) => match serde_json::from_slice::<Vec<Removal>>(&value) {
                    Ok(stored) => {
                        let mut pending = self.pending.lock().unwrap();
                        let since: Vec<Removal> = pending.order.drain(..).collect();
                        pending.set.clear();
                        for removal in stored.into_iter().chain(since) {
                            pending.hold(removal);
                        }
                    }
                    Err(error) => {
                        tracing::warn!(%error, "the search index's waiting removals are unreadable");
                    }
                },
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(%error, "could not read the search index's waiting removals");
                }
            }
        }
        self.flush_removals().await;
    }

    /// Records the removals waiting, for a restart.
    async fn save_removals(&self) {
        let Some(client) = &self.store else {
            return;
        };
        let _saving = self.saving.lock().await;
        let value = {
            let mut pending = self.pending.lock().unwrap();
            if std::mem::take(&mut pending.dropped) {
                tracing::error!(
                    held = HELD,
                    "the search index has failed for long: removals past the limit were let go"
                );
            }
            (!pending.order.is_empty()).then(|| serde_json::to_vec(&pending.order))
        };
        let store = client.state_store();
        let saved = match value {
            Some(Ok(value)) => store.set_custom_value(KEY, value).await.map(drop),
            Some(Err(error)) => {
                tracing::warn!(%error, "could not record the search index's waiting removals");
                return;
            }
            None => store.remove_custom_value(KEY).await.map(drop),
        };
        if let Err(error) = saved {
            tracing::warn!(%error, "could not record the search index's waiting removals");
        }
    }
}
