//! What the notifier has shown on Android, by event, kept across runs: a
//! push and the sync can both bring an event, before and after the process
//! restarts, and it is shown once.
//!
//! It names accounts by their slot, which a new sign-in of the same user
//! does not share, and holds event IDs and times only. It lives in the
//! backend's root, which the process holds the lock of, and is readable by
//! the user alone. An account's entries go when it signs out or is removed,
//! also when that happened while the notifier did not run.

use std::{
    collections::{HashMap, HashSet},
    io,
    path::Path,
};

use serde::{Deserialize, Serialize};

/// How long an event is remembered: longer than any push or sync brings an
/// event late.
pub const KEEP_MS: u64 = 14 * 24 * 60 * 60 * 1000;
/// How many events are remembered at most; past it the oldest go.
pub const MAX: usize = 2000;

#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Ledger {
    /// The account's slot to `event_id` to what was shown.
    shown: HashMap<String, HashMap<String, Entry>>,
}

/// One event shown.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Entry {
    /// When, in milliseconds since the epoch.
    pub at: u64,
    /// It could not be read then: what it says replaces it once it can.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sealed: bool,
}

impl Ledger {
    /// Reads the ledger a run wrote, without what has expired by `now`; an
    /// unreadable one is empty. A part file an interrupted write left goes.
    pub fn load(file: &Path, now: u64) -> Self {
        let _ = std::fs::remove_file(part_of(file));
        let mut ledger: Ledger = std::fs::read(file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        ledger.prune(now);
        ledger
    }

    /// Writes the whole ledger in place of the last, readable by the user
    /// alone. A failed write leaves the last whole one.
    pub fn save(&self, file: &Path) -> io::Result<()> {
        let bytes = serde_json::to_vec(self).map_err(io::Error::other)?;
        write_private(file, &bytes)
    }

    /// The event, unless it expired by `now`.
    pub fn get(&self, slot: &str, event_id: &str, now: u64) -> Option<Entry> {
        self.shown
            .get(slot)?
            .get(event_id)
            .copied()
            .filter(|entry| now.saturating_sub(entry.at) <= KEEP_MS)
    }

    /// Records that `event_id` was shown at `now`, `sealed` when it could
    /// not be read; forgets what is too old or too many.
    pub fn record(&mut self, slot: &str, event_id: &str, now: u64, sealed: bool) {
        self.shown
            .entry(slot.to_owned())
            .or_default()
            .insert(event_id.to_owned(), Entry { at: now, sealed });
        self.prune(now);
    }

    /// Forgets one event, which could not be shown after all.
    pub fn unrecord(&mut self, slot: &str, event_id: &str) {
        if let Some(events) = self.shown.get_mut(slot) {
            events.remove(event_id);
        }
        self.shown.retain(|_, events| !events.is_empty());
    }

    /// Forgets an account that signed out. Whether anything went.
    pub fn forget(&mut self, slot: &str) -> bool {
        self.shown.remove(slot).is_some()
    }

    /// Forgets every account but those in `slots`. Whether anything went.
    pub fn keep_only(&mut self, slots: &HashSet<String>) -> bool {
        let before = self.shown.len();
        self.shown.retain(|slot, _| slots.contains(slot));
        self.shown.len() != before
    }

    fn prune(&mut self, now: u64) {
        for events in self.shown.values_mut() {
            events.retain(|_, entry| now.saturating_sub(entry.at) <= KEEP_MS);
        }
        self.shown.retain(|_, events| !events.is_empty());
        let total = self.len();
        if total <= MAX {
            return;
        }
        // The oldest go, ties broken by name so that the cut is exact.
        let mut all: Vec<(u64, String, String)> = self
            .shown
            .iter()
            .flat_map(|(slot, events)| {
                events
                    .iter()
                    .map(move |(id, entry)| (entry.at, slot.clone(), id.clone()))
            })
            .collect();
        all.sort();
        for (_, slot, id) in all.into_iter().take(total - MAX) {
            if let Some(events) = self.shown.get_mut(&slot) {
                events.remove(&id);
            }
        }
        self.shown.retain(|_, events| !events.is_empty());
    }

    fn len(&self) -> usize {
        self.shown.values().map(HashMap::len).sum()
    }
}

fn part_of(file: &Path) -> std::path::PathBuf {
    let mut name = file.file_name().unwrap_or_default().to_owned();
    name.push(".part");
    file.with_file_name(name)
}

/// Writes `bytes` to `file` beside it and moves it over, so that a run that
/// ends mid-write leaves the last whole file. The folder is made readable
/// by the user alone when it is made, and the file always is.
pub fn write_private(file: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    if let Some(dir) = file.parent() {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(dir)?;
    }
    let part = part_of(file);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut out = options.open(&part)?;
    // A part file an earlier run made with wider rights keeps them on open.
    #[cfg(unix)]
    out.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    out.write_all(bytes)?;
    out.sync_all()?;
    drop(out);
    std::fs::rename(&part, file)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("dirac-ledger-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn an_event_is_shown_once_per_sign_in() {
        let mut ledger = Ledger::default();
        assert!(ledger.get("slot-a", "$1", 1_000).is_none());
        ledger.record("slot-a", "$1", 1_000, false);
        assert!(ledger.get("slot-a", "$1", 1_000).is_some());
        // The same event reaches another account in the same room, or a new
        // sign-in of the same user.
        assert!(ledger.get("slot-b", "$1", 1_000).is_none());
        assert!(ledger.forget("slot-a"));
        assert!(ledger.get("slot-a", "$1", 1_000).is_none());
        assert!(!ledger.forget("slot-a"));
    }

    #[test]
    fn old_and_surplus_events_are_forgotten() {
        let mut ledger = Ledger::default();
        ledger.record("a", "$old", 0, false);
        ledger.record("a", "$new", KEEP_MS + 1, true);
        assert!(ledger.get("a", "$old", KEEP_MS + 1).is_none());
        assert!(ledger.get("a", "$new", KEEP_MS + 1).unwrap().sealed);
        for n in 0..(MAX as u64 + 50) {
            ledger.record("b", &format!("${n}"), KEEP_MS + 2 + n / 10, false);
        }
        assert_eq!(ledger.len(), MAX);
        assert!(
            ledger
                .get("b", &format!("${}", MAX as u64 + 49), KEEP_MS * 2)
                .is_some()
        );
        assert!(ledger.get("b", "$0", KEEP_MS * 2).is_none());
    }

    #[test]
    fn an_event_expires_without_anything_new_being_recorded() {
        let mut ledger = Ledger::default();
        ledger.record("a", "$1", 1_000, false);
        // Nothing else is shown for two weeks: it is not news forever.
        assert!(ledger.get("a", "$1", 1_000 + KEEP_MS).is_some());
        assert!(ledger.get("a", "$1", 1_001 + KEEP_MS).is_none());
        // Nor after a restart.
        let dir = dir("expiry");
        let file = dir.join("ledger.json");
        ledger.save(&file).unwrap();
        let loaded = Ledger::load(&file, 1_001 + KEEP_MS);
        assert_eq!(loaded.len(), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn accounts_no_longer_signed_in_are_forgotten() {
        let mut ledger = Ledger::default();
        ledger.record("a", "$1", 1, false);
        ledger.record("b", "$2", 1, false);
        assert!(ledger.keep_only(&HashSet::from(["b".to_owned()])));
        assert!(ledger.get("a", "$1", 1).is_none());
        assert!(ledger.get("b", "$2", 1).is_some());
        assert!(!ledger.keep_only(&HashSet::from(["b".to_owned()])));
    }

    #[test]
    fn the_ledger_survives_a_restart_and_only_its_user_reads_it() {
        let dir = dir("restart");
        let file = dir.join("nested").join("ledger.json");
        let mut ledger = Ledger::default();
        ledger.record("a", "$1", 5, true);
        ledger.save(&file).unwrap();
        assert_eq!(Ledger::load(&file, 5), ledger);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&file), 0o600);
            assert_eq!(mode(file.parent().unwrap()), 0o700);
        }
        // An interrupted write leaves a part file and the last whole ledger.
        std::fs::write(part_of(&file), b"{\"shown\":").unwrap();
        assert_eq!(Ledger::load(&file, 5), ledger);
        assert!(!part_of(&file).exists());
        std::fs::write(&file, b"{not json").unwrap();
        assert_eq!(Ledger::load(&file, 5), Ledger::default());
        let _ = std::fs::remove_dir_all(dir);
    }
}
