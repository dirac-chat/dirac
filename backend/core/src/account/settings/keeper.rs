//! What this device keeps of an account's settings, and when it writes.
//!
//! Everything here is decided from what is handed in, the time included:
//! the requests, the clock and the storage are `super`'s.

use std::collections::{BTreeMap, BTreeSet};

use dirac_protocol::{
    BackendError,
    settings::{
        AccountSettings, EXPLORE_SERVER, KEYWORD, OfferOutcome, OfferedSetting, SettingChange,
        SettingsChoice, SettingsKept, SettingsLock, SettingsPart, SettingsProblem, SettingsState,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::doc::{self, Doc, Entries, Entry, Kind, Own, OwnEntries};

const SECOND: u64 = 1000;
const MINUTE: u64 = 60 * SECOND;
const HOUR: u64 = 60 * MINUTE;
const DAY: u64 = 24 * HOUR;

/// How long after the user's last change it is written.
const WRITE_AFTER: u64 = 2 * SECOND;
/// Within how long the accounts that do not write at once do.
const LATER_WITHIN: u64 = 6 * HOUR;
/// How long after a failed write the next: doubling, up to the second.
const RETRY: (u64, u64) = (5 * SECOND, HOUR);
/// When this device puts back what another write or the homeserver lost:
/// not at once, since the account's other devices may do the same.
const REPAIR_AFTER: (u64, u64) = (2 * SECOND, 20 * SECOND);
/// How far apart such writes are at least: doubling, up to the second.
const REPAIRS_APART: (u64, u64) = (10 * MINUTE, DAY);

/// A value this device goes by instead of the account's.
#[derive(Clone, Serialize, Deserialize)]
struct Device {
    state: SettingsState,
    entries: OwnEntries,
    /// Whether the account gets them at some later moment, not at once,
    /// where it has none.
    #[serde(default)]
    later: bool,
}

/// The writes that put something back, so that a homeserver that keeps
/// losing it is not written to without end.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Repairs {
    last: u64,
    apart: u64,
    /// What each found in the account, and when.
    found: Vec<(u64, u64)>,
}

/// What is kept across restarts.
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Record {
    /// Everything this device knows the account to have, with what it
    /// changed since.
    #[serde(default)]
    known: BTreeMap<Kind, Doc>,
    /// The parts in which this device goes by its own values.
    #[serde(default)]
    device: BTreeMap<SettingsPart, Device>,
    /// The events the user changed something of, and from when on each may
    /// be written.
    #[serde(default)]
    waiting: BTreeMap<Kind, u64>,
    #[serde(default)]
    repairs: BTreeMap<Kind, Repairs>,
    /// The account's own parts this device offered once: a page that comes
    /// later (another browser of a server) changes nothing by it.
    #[serde(default)]
    offered: BTreeSet<SettingsPart>,
}

/// The account's event, as the homeserver last said it.
#[derive(Default)]
struct Remote {
    doc: Option<Doc>,
    /// Tells one content from another; 0 for none.
    print: u64,
    lock: Option<SettingsLock>,
    /// The user wants it written over although it cannot be read.
    overwrite: bool,
}

#[derive(Default)]
struct Writing {
    /// When the write under way was started.
    since: Option<u64>,
    failures: u32,
    retry_at: u64,
    /// Until when the homeserver asked not to be written to.
    pause_until: u64,
    /// The homeserver refused it: not again before something changes.
    refused: bool,
    /// When what was lost is put back.
    repair_at: Option<u64>,
}

/// Why a write came to nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Failure {
    /// The homeserver could not be reached, or cannot take it now; it may
    /// say how long that lasts, in milliseconds.
    ForNow {
        wait: Option<u64>,
    },
    Refused,
}

pub(super) struct Keeper {
    record: Record,
    remote: BTreeMap<Kind, Remote>,
    writing: BTreeMap<Kind, Writing>,
    /// Whether this run's first sync is in: until then an event that is not
    /// there may still come.
    answered: bool,
    /// A random number.
    random: fn() -> u64,
}

/// `nth` tells the items of a list apart where nobody says when they were
/// added: they keep their order, and every time of a change is later.
fn from_offer((nth, offered): (usize, &OfferedSetting), now: u64) -> Own {
    let time = match offered.age {
        Some(age) => now.saturating_sub(age),
        None if dirac_protocol::settings::item_of(&offered.key).is_some() => nth as u64,
        None => 0,
    };
    Own {
        entry: Entry::new(offered.value.clone(), time),
        chosen: offered.chosen,
    }
}

/// Whether the names are of `part`, and the values can be theirs.
fn check<'a>(
    values: impl IntoIterator<Item = (&'a str, &'a Value)>,
    part: Option<SettingsPart>,
) -> Result<(), BackendError> {
    for (name, value) in values {
        // The name is not said: a keyword is in it.
        match dirac_protocol::settings::part_of(name) {
            Some(its) if part.is_none_or(|part| part == its) => {}
            _ => return Err(BackendError::bad_request("not a setting this keeps")),
        }
        if !doc::valid(name, value) {
            return Err(BackendError::bad_request("not a value a setting can have"));
        }
    }
    Ok(())
}

impl Keeper {
    pub fn new(mut record: Record, now: u64, random: fn() -> u64) -> Self {
        for doc in record.known.values_mut() {
            for entries in doc.parts.values_mut() {
                doc::redate(entries, now);
            }
        }
        for own in record
            .device
            .values_mut()
            .flat_map(|d| d.entries.values_mut())
        {
            doc::redate_one(&mut own.entry, now);
        }
        for at in record.waiting.values_mut() {
            *at = (*at).min(now + LATER_WITHIN);
        }
        Self {
            record,
            remote: BTreeMap::new(),
            writing: BTreeMap::new(),
            answered: false,
            random,
        }
    }

    pub fn record(&self) -> &Record {
        &self.record
    }

    fn known(&self, part: SettingsPart) -> Option<&Entries> {
        self.record.known.get(&Kind::of(part))?.parts.get(&part)
    }

    fn known_mut(&mut self, part: SettingsPart) -> &mut Entries {
        let doc = self.record.known.entry(Kind::of(part)).or_default();
        doc.parts.entry(part).or_default()
    }

    /// Whether it is known what the account has of `part`.
    fn settled(&self, part: SettingsPart) -> bool {
        let remote = self.remote.get(&Kind::of(part));
        self.answered && remote.is_none_or(|remote| remote.lock.is_none())
    }

    /// The homeserver said what the event `kind` holds: what was read of
    /// it, or why it cannot be. `print` tells the content from another.
    pub fn arrived(
        &mut self,
        kind: Kind,
        read: Result<Option<Doc>, SettingsLock>,
        print: u64,
        now: u64,
    ) {
        let remote = self.remote.entry(kind).or_default();
        let (doc, lock) = match read {
            Ok(doc) => (doc, None),
            Err(lock) => (None, Some(lock)),
        };
        if remote.print != print {
            remote.overwrite = false;
        }
        *remote = Remote {
            doc: doc.clone(),
            print,
            lock,
            overwrite: remote.overwrite,
        };
        if let Some(doc) = doc {
            for (part, ..) in kind.parts() {
                self.take(*part, &doc);
            }
            self.record.known.entry(kind).or_default().rest = doc.rest;
        }
        self.settle(now);
    }

    /// Takes in what the account has of one part.
    fn take(&mut self, part: SettingsPart, doc: &Doc) {
        let theirs = doc.parts.get(&part).cloned().unwrap_or_default();
        let known = self.record.known.entry(Kind::of(part)).or_default();
        let ours = known.sets.get(&part);
        let named = doc.sets.get(&part);
        if let (Some(ours), Some(named)) = (ours, named)
            && ours != named
        {
            // Another device brought its settings at the same moment, and
            // they stand. What this one had is its own now.
            let had = known.parts.insert(part, theirs).unwrap_or_default();
            known.sets.insert(part, named.clone());
            self.record.device.entry(part).or_insert_with(|| Device {
                state: SettingsState::Starting,
                entries: had
                    .into_iter()
                    .map(|(name, entry)| {
                        (
                            name,
                            Own {
                                entry,
                                chosen: true,
                            },
                        )
                    })
                    .collect(),
                later: false,
            });
            return;
        }
        if let Some(named) = named {
            known.sets.insert(part, named.clone());
        }
        doc::merge(known.parts.entry(part).or_default(), &theirs);
    }

    /// This run's first sync is in: an event that did not come is not there.
    pub fn answered(&mut self, now: u64) {
        self.answered = true;
        self.settle(now);
    }

    /// The homeserver is reached again: what failed is tried at once.
    pub fn reached(&mut self) {
        for writing in self.writing.values_mut() {
            writing.retry_at = 0;
        }
    }

    /// Settles what this device offered or keeps to itself, as far as the
    /// account's settings are known.
    fn settle(&mut self, now: u64) {
        for part in SettingsPart::ALL {
            let state = self.record.device.get(&part).map(|device| device.state);
            if !matches!(
                state,
                Some(SettingsState::Starting | SettingsState::Undecided)
            ) || !self.settled(part)
            {
                continue;
            }
            let device = self.record.device.remove(&part).expect("it is there");
            if let Err((device, _)) = self.unite(part, device, now) {
                self.record.device.insert(part, device);
            }
        }
    }

    /// Makes one of what this device brings and what the account has:
    /// `Given` where it had nothing, `Joined` where it is the same or this
    /// device had chosen nothing. What differs is handed back with the
    /// names.
    fn unite(
        &mut self,
        part: SettingsPart,
        mut device: Device,
        now: u64,
    ) -> Result<OfferOutcome, (Device, Vec<String>)> {
        let chose = device.entries.values().any(|own| own.chosen);
        let theirs = self.known(part).filter(|theirs| !theirs.is_empty());
        if let Some(theirs) = theirs {
            let differs = doc::differs(&device.entries, theirs);
            if chose && !differs.is_empty() {
                device.state = SettingsState::Undecided;
                return Err((device, differs));
            }
            return Ok(OfferOutcome::Joined);
        }
        if chose {
            let kind = Kind::of(part);
            let known = self.record.known.entry(kind).or_default();
            known.sets.insert(part, crate::util::random_id());
            let brought = device.entries.into_iter().filter(|(_, own)| own.chosen);
            *self.known_mut(part) = brought.map(|(name, own)| (name, own.entry)).collect();
            let wait = match device.later {
                true => (self.random)() % LATER_WITHIN,
                false => WRITE_AFTER,
            };
            self.changed(kind, now + wait);
        }
        Ok(OfferOutcome::Given)
    }

    /// The user changed something of `kind`: written from `at` on, and what
    /// failed before starts over.
    fn changed(&mut self, kind: Kind, at: u64) {
        self.record.waiting.insert(kind, at);
        self.record.repairs.remove(&kind);
        let writing = self.writing.entry(kind).or_default();
        *writing = Writing {
            since: writing.since,
            pause_until: writing.pause_until,
            ..Writing::default()
        };
    }

    pub fn set(&mut self, changes: &[SettingChange], now: u64) -> Result<(), BackendError> {
        check(
            changes
                .iter()
                .map(|change| (change.key.as_str(), &change.value)),
            None,
        )?;
        for change in changes {
            let part = dirac_protocol::settings::part_of(&change.key).expect("checked above");
            let at = now.saturating_sub(change.age);
            if let Some(device) = self.record.device.get_mut(&part)
                && part.is_accounts()
            {
                let own = device.entries.get(&change.key);
                if own.is_none_or(|own| own.entry.value != change.value) {
                    let time = own.map_or(at, |own| at.max(own.entry.time + 1));
                    let entry = Entry::new(change.value.clone(), time);
                    let own = Own {
                        entry,
                        chosen: true,
                    };
                    device.entries.insert(change.key.clone(), own);
                }
            } else if doc::change(self.known_mut(part), &change.key, change.value.clone(), at) {
                self.changed(Kind::of(part), now + WRITE_AFTER);
            }
        }
        Ok(())
    }

    /// Takes what this device has of a part, for the account to have where
    /// it has nothing. Of the account's own parts the offer is kept until
    /// that is known; the user's are the UI's to keep.
    pub fn offer(
        &mut self,
        part: SettingsPart,
        values: &[OfferedSetting],
        later: bool,
        now: u64,
    ) -> Result<(OfferOutcome, Vec<String>), BackendError> {
        check(
            values
                .iter()
                .map(|offered| (offered.key.as_str(), &offered.value)),
            Some(part),
        )?;
        let device = Device {
            state: SettingsState::Starting,
            entries: values
                .iter()
                .enumerate()
                .map(|(nth, offered)| (offered.key.clone(), from_offer((nth, offered), now)))
                .collect(),
            later,
        };
        if part.is_accounts() && !self.record.offered.insert(part) {
            return Ok((OfferOutcome::Joined, Vec::new()));
        }
        if !self.settled(part) {
            if part.is_accounts() {
                self.record.device.insert(part, device);
            }
            return Ok((OfferOutcome::Waits, Vec::new()));
        }
        match self.unite(part, device, now) {
            Ok(outcome) => Ok((outcome, Vec::new())),
            Err((device, differs)) => {
                if part.is_accounts() {
                    self.record.device.insert(part, device);
                }
                Ok((OfferOutcome::Differs, differs))
            }
        }
    }

    pub fn choose(&mut self, part: SettingsPart, choice: SettingsChoice, now: u64) {
        match choice {
            SettingsChoice::Together => {
                let Some(mut device) = self.record.device.remove(&part) else {
                    return;
                };
                if !self.settled(part) {
                    device.state = SettingsState::Starting;
                    self.record.device.insert(part, device);
                } else if part.is_accounts() && self.known(part).is_none_or(Entries::is_empty) {
                    let _ = self.unite(part, device, now);
                }
            }
            SettingsChoice::Apart if part.is_accounts() => {
                let known = self.known(part).cloned().unwrap_or_default();
                let device = self.record.device.entry(part).or_insert_with(|| Device {
                    state: SettingsState::Apart,
                    entries: known
                        .into_iter()
                        .map(|(name, entry)| {
                            (
                                name,
                                Own {
                                    entry,
                                    chosen: true,
                                },
                            )
                        })
                        .collect(),
                    later: false,
                });
                device.state = SettingsState::Apart;
            }
            // The UI keeps the user's own values: only the question ends.
            SettingsChoice::Apart => {
                self.record.device.remove(&part);
            }
            SettingsChoice::Overwrite => {
                let kind = Kind::of(part);
                if let Some(remote) = self.remote.get_mut(&kind)
                    && remote.lock.is_some()
                {
                    remote.overwrite = true;
                    self.changed(kind, now);
                }
            }
            SettingsChoice::Noted => {}
        }
    }

    /// Whether the account lacks something this device knows it to have, or
    /// has changed.
    fn wanted(&self, kind: Kind) -> bool {
        let nothing = Remote::default();
        let remote = self.remote.get(&kind).unwrap_or(&nothing);
        if remote.lock.is_some() {
            return remote.overwrite;
        }
        let Some(known) = self.record.known.get(&kind) else {
            return false;
        };
        let none = Entries::new();
        known.parts.iter().any(|(part, ours)| {
            let theirs = remote.doc.as_ref().and_then(|doc| doc.parts.get(part));
            doc::adds(ours, theirs.unwrap_or(&none))
        })
    }

    fn too_large(&self, kind: Kind) -> bool {
        self.record.known.get(&kind).is_some_and(|known| {
            known.content(kind).is_none() || known.parts.values().any(doc::too_many)
        })
    }

    /// The next event to write, and when; none while nothing is.
    pub fn due(&mut self, now: u64) -> Option<(u64, Kind)> {
        if !self.answered {
            return None;
        }
        Kind::ALL
            .into_iter()
            .filter_map(|kind| Some((self.due_at(kind, now)?, kind)))
            .min()
    }

    fn due_at(&mut self, kind: Kind, now: u64) -> Option<u64> {
        if !self.wanted(kind) {
            // Another device wrote it, or it was put back. Not known of an
            // event that cannot be read: what was changed goes on waiting.
            let shut = self
                .remote
                .get(&kind)
                .is_some_and(|remote| remote.lock.is_some());
            if !shut && self.writing.get(&kind).is_none_or(|w| w.since.is_none()) {
                self.record.waiting.remove(&kind);
            }
            self.writing.entry(kind).or_default().repair_at = None;
            return None;
        }
        // Until the private event can be sealed, nothing of it is written.
        if kind == Kind::Private || self.too_large(kind) {
            return None;
        }
        let random = self.random;
        let writing = self.writing.entry(kind).or_default();
        if writing.since.is_some() || writing.refused {
            return None;
        }
        let not_before = writing.retry_at.max(writing.pause_until);
        if let Some(at) = self.record.waiting.get_mut(&kind) {
            // Where the clock was set back, not after years.
            *at = (*at).min(now + LATER_WITHIN);
            return Some((*at).max(not_before));
        }
        let print = self.remote.get(&kind).map_or(0, |remote| remote.print);
        let repairs = self.record.repairs.get(&kind).cloned().unwrap_or_default();
        let (least, most) = REPAIR_AFTER;
        let at = *writing
            .repair_at
            .get_or_insert_with(|| now + least + random() % (most - least));
        let apart = match repairs.last {
            0 => 0,
            last if now.saturating_sub(last) >= DAY => 0,
            last => last + repairs.apart,
        };
        let again = repairs
            .found
            .iter()
            .find(|(found, _)| *found == print)
            .map_or(0, |(_, when)| when + DAY);
        Some(at.max(apart).max(again).max(not_before))
    }

    /// The event to write now. The answer goes to `written`.
    pub fn write(&mut self, kind: Kind, now: u64) -> Option<Doc> {
        let known = self.record.known.get(&kind)?.clone();
        self.writing.entry(kind).or_default().since = Some(now);
        Some(known)
    }

    /// The session is about to end: what waits is due now. Says of which
    /// events; what cannot be written now is left out.
    pub fn hurry(&mut self, now: u64) -> Vec<Kind> {
        if !self.answered {
            return Vec::new();
        }
        let mut kinds = Vec::new();
        for kind in Kind::ALL {
            let writing = self.writing.get(&kind);
            let under_way = writing.is_some_and(|writing| writing.since.is_some());
            let failed =
                writing.is_some_and(|writing| writing.failures > 0 || writing.pause_until > now);
            if !failed
                && self.record.waiting.contains_key(&kind)
                && (under_way || self.due_at(kind, now).is_some())
            {
                self.record.waiting.insert(kind, now);
                kinds.push(kind);
            }
        }
        kinds
    }

    /// What became of a write: the homeserver has `wrote`, whose content has
    /// the `print`, or why it has not.
    pub fn written(&mut self, kind: Kind, wrote: Doc, result: Result<u64, Failure>, now: u64) {
        let writing = self.writing.entry(kind).or_default();
        let since = writing.since.take().unwrap_or(now);
        match result {
            Ok(print) => {
                writing.failures = 0;
                writing.retry_at = 0;
                writing.repair_at = None;
                let remote = self.remote.entry(kind).or_default();
                let found = remote.print;
                *remote = Remote {
                    doc: Some(wrote),
                    print,
                    ..Remote::default()
                };
                match self.record.waiting.get(&kind) {
                    // Changed again meanwhile: that is written as any change.
                    Some(at) if *at > since => {}
                    Some(_) => {
                        self.record.waiting.remove(&kind);
                    }
                    None => {
                        let repairs = self.record.repairs.entry(kind).or_default();
                        let rested = now.saturating_sub(repairs.last) >= DAY;
                        let (least, most) = REPAIRS_APART;
                        repairs.apart = match rested {
                            true => least,
                            false => (repairs.apart * 2).clamp(least, most),
                        };
                        repairs.last = now;
                        repairs
                            .found
                            .retain(|(print, when)| *print != found && when + DAY > now);
                        repairs.found.push((found, now));
                    }
                }
            }
            Err(Failure::Refused) => writing.refused = true,
            Err(Failure::ForNow { wait }) => {
                let (least, most) = RETRY;
                let pause = (least << writing.failures.min(16)).min(most);
                writing.failures += 1;
                writing.retry_at = now + pause;
                writing.pause_until = now + wait.unwrap_or(0).min(DAY);
            }
        }
    }

    /// What the UI gets to see.
    pub fn shown(&self) -> AccountSettings {
        let mut shown = AccountSettings::default();
        for part in SettingsPart::ALL {
            let kind = Kind::of(part);
            let none = Entries::new();
            let known = self.known(part).unwrap_or(&none);
            let device = self.record.device.get(&part);
            let own: Option<Entries> = device.filter(|_| part.is_accounts()).map(|device| {
                let entries = device.entries.iter();
                entries
                    .map(|(name, own)| (name.clone(), own.entry.clone()))
                    .collect()
            });
            let force = own.as_ref().unwrap_or(known);
            let lock = self.remote.get(&kind).and_then(|remote| remote.lock);
            let of = shown.part_mut(part);
            of.values = doc::values(force);
            of.kept = match known.values().any(|entry| !entry.value.is_null()) {
                true => SettingsKept::Something,
                false if self.settled(part) => SettingsKept::Nothing,
                false => SettingsKept::Unknown,
            };
            of.state = device.map_or(SettingsState::Together, |device| device.state);
            of.differs = device
                .filter(|device| device.state != SettingsState::Starting)
                .map(|device| doc::differs(&device.entries, known))
                .unwrap_or_default();
            of.locked = lock;
            of.waiting = self.record.waiting.contains_key(&kind);
            of.problem = if self.too_large(kind) {
                Some(SettingsProblem::TooLarge)
            } else {
                let refused = self
                    .writing
                    .get(&kind)
                    .is_some_and(|writing| writing.refused);
                refused.then_some(SettingsProblem::Refused)
            };
            match part {
                SettingsPart::AccountPrivate => shown.keywords = doc::items(force, KEYWORD),
                SettingsPart::You => shown.explore_servers = doc::items(force, EXPLORE_SERVER),
                _ => {}
            }
        }
        shown
    }
}

#[cfg(test)]
mod tests;
