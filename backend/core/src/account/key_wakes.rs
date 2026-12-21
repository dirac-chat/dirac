//! What may change what the homeserver says of the account's key backup or
//! its identity: what asks it about them again at once, instead of waiting
//! out the slow checks between (`backup_status_task`,
//! `identity_damage_task`).

use futures_util::{StreamExt, stream::select_all};
use matrix_sdk::{
    event_handler::EventHandlerDropGuard,
    ruma::{
        events::{AnyGlobalAccountDataEvent, AnyToDeviceEvent},
        serde::Raw,
        time::Instant,
    },
    sleep::sleep,
};

use super::Active;
use crate::util::{BoxStream, boxed};

/// How long the slow checks wait at most while the answer stays the same.
#[cfg(not(test))]
pub(super) const LONGEST_WAIT: std::time::Duration = std::time::Duration::from_secs(10 * 60);
#[cfg(test)]
pub(super) const LONGEST_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// Waits until `first` has passed since `asked`: a wake asks at once, but
/// never sooner after the last ask than the check's first wait, however
/// many wakes come (a message to this device comes with every room key).
pub(super) async fn not_before(asked: Option<Instant>, first: std::time::Duration) {
    if let Some(asked) = asked {
        sleep((asked + first).saturating_duration_since(Instant::now())).await;
    }
}

/// The next wait of a slow check: doubled while its answer stays the same,
/// up to `LONGEST_WAIT`, and the first one again when it changes.
pub(super) fn next_wait(
    wait: std::time::Duration,
    first: std::time::Duration,
    same: bool,
) -> std::time::Duration {
    if same {
        (wait * 2).min(LONGEST_WAIT).max(first)
    } else {
        first
    }
}

/// A stream of wakes, with the handlers it is fed by.
pub(super) struct KeyWakes {
    pub stream: BoxStream<()>,
    _handlers: [EventHandlerDropGuard; 2],
}

impl Active {
    /// The user opened what shows the account's security, or acted there.
    pub(super) fn looked_at_keys(&self) {
        self.key_looks.update(|looks| *looks += 1);
    }

    /// Wakes for what may change the homeserver's answer: account data a
    /// sync brought (the backup's and recovery's, also those another device
    /// wrote), a message to this device, a change of the account's own
    /// devices or identity, the user looking or acting (`looked_at_keys`),
    /// and the syncs answered again after they were not.
    pub(super) async fn key_wakes(&self) -> KeyWakes {
        let heard = eyeball::SharedObservable::new(0u64);
        let account_data = {
            let heard = heard.clone();
            self.client
                .add_event_handler(move |_: Raw<AnyGlobalAccountDataEvent>| {
                    heard.update(|count| *count += 1);
                    async {}
                })
        };
        let to_device = {
            let heard = heard.clone();
            self.client
                .add_event_handler(move |_: Raw<AnyToDeviceEvent>| {
                    heard.update(|count| *count += 1);
                    async {}
                })
        };
        let encryption = self.client.encryption();
        let own = self.user_id.clone();
        let identities_own = own.clone();
        let devices = encryption.devices_stream().await.ok();
        let identities = encryption.user_identities_stream().await.ok();
        // Answered again: the first reading is how it is now, not a change.
        let mut reached_before = None;
        let back = self.reached().filter_map(move |reached| {
            let back = reached && reached_before == Some(false);
            reached_before = Some(reached);
            async move { back.then_some(()) }
        });
        let stream =
            boxed(select_all([
                boxed(heard.subscribe().map(|_| ())),
                boxed(self.key_looks.subscribe().map(|_| ())),
                boxed(back),
                boxed(
                    futures_util::stream::iter(devices)
                        .flatten()
                        .filter_map(move |updates| {
                            let ours = updates.new.contains_key(&own)
                                || updates.changed.contains_key(&own)
                                || updates.deleted.contains_key(&own);
                            async move { ours.then_some(()) }
                        }),
                ),
                boxed(futures_util::stream::iter(identities).flatten().filter_map(
                    move |updates| {
                        let ours = updates.new.contains_key(&identities_own)
                            || updates.changed.contains_key(&identities_own);
                        async move { ours.then_some(()) }
                    },
                )),
            ]));
        KeyWakes {
            stream,
            _handlers: [
                self.client.event_handler_drop_guard(account_data),
                self.client.event_handler_drop_guard(to_device),
            ],
        }
    }
}
