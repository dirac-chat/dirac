//! What may change what the homeserver says of the account's key backup or
//! its identity: what asks it about them again at once, instead of waiting
//! out the slow checks between (`backup_status_task`,
//! `identity_damage_task`).

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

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

use super::{
    Active,
    crypto::{BACKUP_DISABLED, KEY_BACKUP},
};
use crate::util::{BoxStream, boxed};

/// How long the slow checks wait at most while the answer stays the same.
#[cfg(not(test))]
pub(super) const LONGEST_WAIT: std::time::Duration = std::time::Duration::from_secs(10 * 60);
#[cfg(test)]
pub(super) const LONGEST_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// Waits until `at`, for good without one.
pub(super) async fn until(at: Option<Instant>) {
    match at {
        Some(at) => sleep(at.saturating_duration_since(Instant::now())).await,
        None => std::future::pending().await,
    }
}

/// When a check due at `next` is due once a wake came: at `soonest`, which
/// is the check's first wait after it asked last, however many wakes come,
/// but never later than it was due already.
pub(super) fn brought_forward(next: Option<Instant>, soonest: Instant) -> Option<Instant> {
    Some(next.map_or(soonest, |next| next.min(soonest)))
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

/// Why a check of the account's keys is woken.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum KeyWake {
    /// Something the homeserver's answer depends on may have changed.
    Changed,
    /// The user looked at what shows the account's security, or acted there.
    Looked,
}

/// A stream of wakes, with the handlers it is fed by.
pub(super) struct KeyWakes {
    pub stream: BoxStream<KeyWake>,
    _handlers: [EventHandlerDropGuard; 2],
}

fn event_type<T>(event: &Raw<T>) -> Option<String> {
    event.get_field("type").ok().flatten()
}

/// Whether account data of this type may tell of the backup, recovery or
/// the identity.
fn about_keys(event_type: &str) -> bool {
    event_type.starts_with("m.secret_storage.")
        || event_type.starts_with("m.cross_signing.")
        || event_type.starts_with("m.megolm_backup.")
        || matches!(event_type, KEY_BACKUP | BACKUP_DISABLED)
}

/// The content of account data about the keys, by its type.
fn key_data(event: &Raw<AnyGlobalAccountDataEvent>) -> Option<(String, serde_json::Value)> {
    let event_type = event_type(event).filter(|event_type| about_keys(event_type))?;
    Some((event_type, event.get_field("content").ok().flatten()?))
}

/// Whether a message to this device of this type may: a secret, or a
/// verification. Most others are room keys, which come with every message.
fn tells_of_keys(event_type: &str) -> bool {
    event_type.starts_with("m.secret.") || event_type.starts_with("m.key.verification.")
}

impl Active {
    /// The user opened what shows the account's security, or acted there.
    pub(super) fn looked_at_keys(&self) {
        self.key_looks.update(|looks| *looks += 1);
    }

    /// Wakes for what may change the homeserver's answer: changed account
    /// data of the backup, recovery or the identity, also what another device
    /// wrote, a secret or a verification sent to this device, a change of the
    /// account's own devices or identity, the user looking or acting
    /// (`looked_at_keys`), and the syncs answered again after they were not.
    pub(super) async fn key_wakes(&self) -> KeyWakes {
        let heard = eyeball::SharedObservable::new(0u64);
        let told = heard.subscribe();
        // A homeserver serves all account data again to a sync that starts
        // anew, as at every start of the app: what is stored already tells
        // nothing. One that cannot be read counts as a change once.
        let stored = self.client.state_store().get_account_data_events().await;
        let known: HashMap<_, _> = stored
            .unwrap_or_default()
            .iter()
            .filter_map(key_data)
            .collect();
        let account_data = {
            let heard = heard.clone();
            let known = Arc::new(Mutex::new(known));
            self.client
                .add_event_handler(move |event: Raw<AnyGlobalAccountDataEvent>| {
                    if let Some((event_type, content)) = key_data(&event) {
                        let before = known.lock().unwrap().insert(event_type, content.clone());
                        if before != Some(content) {
                            heard.update(|count| *count += 1);
                        }
                    }
                    async {}
                })
        };
        let to_device = {
            let heard = heard.clone();
            self.client
                .add_event_handler(move |event: Raw<AnyToDeviceEvent>| {
                    if event_type(&event).is_some_and(|event_type| tells_of_keys(&event_type)) {
                        heard.update(|count| *count += 1);
                    }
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
            async move { back.then_some(KeyWake::Changed) }
        });
        let stream =
            boxed(select_all([
                boxed(told.map(|_| KeyWake::Changed)),
                boxed(self.key_looks.subscribe().map(|_| KeyWake::Looked)),
                boxed(back),
                boxed(
                    futures_util::stream::iter(devices)
                        .flatten()
                        .filter_map(move |updates| {
                            let ours = updates.new.contains_key(&own)
                                || updates.changed.contains_key(&own)
                                || updates.deleted.contains_key(&own);
                            async move { ours.then_some(KeyWake::Changed) }
                        }),
                ),
                boxed(futures_util::stream::iter(identities).flatten().filter_map(
                    move |updates| {
                        let ours = updates.new.contains_key(&identities_own)
                            || updates.changed.contains_key(&identities_own);
                        async move { ours.then_some(KeyWake::Changed) }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_is_about_the_keys_wakes() {
        for told in [
            "m.megolm_backup.v1",
            "m.secret_storage.default_key",
            "m.secret_storage.key.abc",
            "m.cross_signing.master",
            "m.key_backup",
            "m.org.matrix.custom.backup_disabled",
        ] {
            assert!(about_keys(told), "{told}");
        }
        for other in ["m.direct", "m.push_rules", "chat.dirac.read_position"] {
            assert!(!about_keys(other), "{other}");
        }
        assert!(tells_of_keys("m.secret.send"));
        assert!(tells_of_keys("m.key.verification.done"));
        for other in ["m.room_key", "m.room.encrypted", "m.forwarded_room_key"] {
            assert!(!tells_of_keys(other), "{other}");
        }
    }
}
