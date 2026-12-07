//! What the notifier has shown, by event, kept across runs: a push and the
//! sync can both bring an event, before and after the process restarts, and
//! it is shown once.

use std::{collections::HashMap, path::PathBuf};

use serde::{Deserialize, Serialize};

/// How long an event is remembered: longer than any push or sync brings an
/// event late.
const KEEP_MS: u64 = 14 * 24 * 60 * 60 * 1000;
/// How many events are remembered at most; past it the oldest go.
const MAX: usize = 2000;

#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Ledger {
    /// `account` to `event_id` to when it was shown, in milliseconds since
    /// the epoch.
    shown: HashMap<String, HashMap<String, u64>>,
}

impl Ledger {
    /// Reads the ledger a run wrote; an unreadable one is empty.
    pub fn load(file: Option<&PathBuf>) -> Self {
        file.and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, file: Option<&PathBuf>) {
        let Some(file) = file else {
            return;
        };
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        // Written beside and moved over, so a run that ends mid-write leaves
        // the last whole ledger.
        let part = file.with_extension("part");
        if let Ok(bytes) = serde_json::to_vec(self)
            && std::fs::write(&part, bytes).is_ok()
        {
            let _ = std::fs::rename(&part, file);
        }
    }

    pub fn has(&self, account: &str, event_id: &str) -> bool {
        self.shown
            .get(account)
            .is_some_and(|events| events.contains_key(event_id))
    }

    /// Records that `event_id` was shown at `now`; forgets what is too old
    /// or too many.
    pub fn record(&mut self, account: &str, event_id: &str, now: u64) {
        self.shown
            .entry(account.to_owned())
            .or_default()
            .insert(event_id.to_owned(), now);
        self.prune(now);
    }

    /// Forgets an account that signed out.
    pub fn forget(&mut self, account: &str) {
        self.shown.remove(account);
    }

    fn prune(&mut self, now: u64) {
        for events in self.shown.values_mut() {
            events.retain(|_, at| now.saturating_sub(*at) <= KEEP_MS);
        }
        self.shown.retain(|_, events| !events.is_empty());
        let total: usize = self.shown.values().map(HashMap::len).sum();
        if total <= MAX {
            return;
        }
        let mut all: Vec<u64> = self
            .shown
            .values()
            .flat_map(|events| events.values().copied())
            .collect();
        all.sort_unstable();
        let oldest_kept = all[total - MAX];
        let mut over = total - MAX;
        for events in self.shown.values_mut() {
            events.retain(|_, at| {
                if over > 0 && *at < oldest_kept {
                    over -= 1;
                    false
                } else {
                    true
                }
            });
        }
        // Ties at the boundary: drop as many more as needed.
        for events in self.shown.values_mut() {
            if over == 0 {
                break;
            }
            let ties: Vec<String> = events
                .iter()
                .filter(|(_, at)| **at == oldest_kept)
                .map(|(id, _)| id.clone())
                .take(over)
                .collect();
            over -= ties.len();
            for id in ties {
                events.remove(&id);
            }
        }
        self.shown.retain(|_, events| !events.is_empty());
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.shown.values().map(HashMap::len).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_event_is_shown_once_per_account() {
        let mut ledger = Ledger::default();
        assert!(!ledger.has("@a:x", "$1"));
        ledger.record("@a:x", "$1", 1_000);
        assert!(ledger.has("@a:x", "$1"));
        // The same event reaches another account in the same room.
        assert!(!ledger.has("@b:x", "$1"));
        ledger.forget("@a:x");
        assert!(!ledger.has("@a:x", "$1"));
    }

    #[test]
    fn old_and_surplus_events_are_forgotten() {
        let mut ledger = Ledger::default();
        ledger.record("@a:x", "$old", 0);
        ledger.record("@a:x", "$new", KEEP_MS + 1);
        assert!(!ledger.has("@a:x", "$old"));
        assert!(ledger.has("@a:x", "$new"));
        for n in 0..(MAX as u64 + 50) {
            ledger.record("@b:x", &format!("${n}"), KEEP_MS + 2 + n / 10);
        }
        assert_eq!(ledger.len(), MAX);
        // The newest stay.
        assert!(ledger.has("@b:x", &format!("${}", MAX as u64 + 49)));
        assert!(!ledger.has("@b:x", "$0"));
    }

    #[test]
    fn the_ledger_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("dirac-ledger-{}", std::process::id()));
        let file = dir.join("ledger.json");
        let mut ledger = Ledger::default();
        ledger.record("@a:x", "$1", 5);
        ledger.save(Some(&file));
        assert_eq!(Ledger::load(Some(&file)), ledger);
        std::fs::write(&file, b"{not json").unwrap();
        assert_eq!(Ledger::load(Some(&file)), Ledger::default());
        let _ = std::fs::remove_dir_all(dir);
    }
}
