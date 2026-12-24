//! What this device keeps of an account's settings, and when it writes.
//!
//! Everything here is decided from what is handed in, the time included:
//! the requests, the clock and the storage are `super`'s.

use std::collections::{BTreeMap, BTreeSet};

use dirac_protocol::{
    BackendError,
    settings::{
        AccountSettings, EXPLORE_SERVER, KEYWORD, OfferOutcome, OfferedSetting, SettingChange,
        SettingKey, SettingsChoice, SettingsKept, SettingsLock, SettingsNote, SettingsOffered,
        SettingsPart, SettingsProblem, SettingsState,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::doc::{self, Doc, Entries, Entry, Kind, Own, OwnEntries};

mod reading;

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
/// The same while its own last write may still come back with the sync, which
/// a homeserver far away takes seconds for.
const REPAIR_AFTER_WRITE: (u64, u64) = (10 * SECOND, 30 * SECOND);
/// How far apart such writes are at least: doubling, up to the second.
const REPAIRS_APART: (u64, u64) = (10 * MINUTE, DAY);
/// How often within two days the same content is replaced before that is done
/// once a day only. Once would not do: a device that has not heard of this
/// one's change may write the same again.
const SAME_REPAIRED: usize = 2;

/// A value this device goes by instead of the account's.
#[derive(Clone, Serialize)]
struct Device {
    state: SettingsState,
    entries: OwnEntries,
    /// Whether the account gets them at some later moment, not at once,
    /// where it has none.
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

/// What is kept across restarts; read back by `Record::read` alone.
#[derive(Clone, Default, Serialize)]
pub(super) struct Record {
    /// Everything this device knows the account to have, with what it
    /// changed since.
    known: BTreeMap<Kind, Doc>,
    /// The parts in which this device goes by its own values.
    device: BTreeMap<SettingsPart, Device>,
    /// The events the user changed something of, and from when on each may
    /// be written.
    waiting: BTreeMap<Kind, u64>,
    repairs: BTreeMap<Kind, Repairs>,
    /// The account's own parts that were offered here once: until then the
    /// account's settings showed nowhere.
    offered: BTreeSet<SettingsPart>,
    /// The parts this device gives the account, which had none. Until they
    /// are written nobody else can know of them: they get their name with
    /// the write, and another device's set goes before.
    giving: BTreeSet<SettingsPart>,
    /// The parts in which the account has something of this device: it
    /// brought choices of its own along, or the user changed something here.
    /// In any other it only follows.
    ours: BTreeSet<SettingsPart>,
    /// What this device ever learned of the encrypted settings.
    private: Seen,
    /// Something the user is to be told once of the encrypted settings.
    note: Option<SettingsNote>,
    /// This device just signed in, and whether the account had encrypted
    /// settings before is not said yet.
    new_here: bool,
    /// The encryption identity was reset here before it was known what the
    /// account has: `identity_reset` is due once the private event comes.
    reset: bool,
}

/// How much of the account's encrypted settings this device ever saw.
#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Seen {
    #[default]
    NotYet,
    /// The account had none.
    Nothing,
    /// The account had some, which it could not read.
    Shut,
    /// The same, and later there were none: somebody emptied the event,
    /// which says nothing of what was chosen. The user was told.
    Gone,
    /// It read or wrote them: a choice it does not have was none.
    Them,
}

/// What an event turned out to hold.
pub(super) enum Read {
    /// `None` where it holds nothing.
    Open(Option<Doc>),
    /// Something this device cannot use, and why, once that is known.
    Shut(Option<SettingsLock>),
}

impl From<Result<Option<Doc>, SettingsLock>> for Read {
    fn from(read: Result<Option<Doc>, SettingsLock>) -> Self {
        match read {
            Ok(doc) => Self::Open(doc),
            Err(lock) => Self::Shut(Some(lock)),
        }
    }
}

/// The account's event, as the homeserver last said it.
#[derive(Default)]
struct Remote {
    doc: Option<Doc>,
    /// Tells one content from another; 0 for none.
    print: u64,
    /// It holds something this device cannot use.
    shut: bool,
    lock: Option<SettingsLock>,
    /// The user wants it written over although it cannot be read.
    overwrite: bool,
}

#[derive(Default)]
struct Writing {
    /// When the write under way was started.
    since: Option<u64>,
    /// What the account had then.
    found: u64,
    /// The homeserver said something of the event since: which of the two it
    /// got later the answer to the write does not say.
    news: bool,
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
    /// Whether this device can encrypt for the account, or why not, once
    /// that is known.
    key: Result<(), Option<SettingsLock>>,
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
        // A name from a clock that was far ahead is none to the others: the
        // next write gives another.
        for doc in record.known.values_mut() {
            doc.sets.retain(|part, name| {
                let good = doc::is_set_name(name, now);
                if !good {
                    record.giving.insert(*part);
                }
                good
            });
        }
        Self {
            record,
            remote: BTreeMap::new(),
            writing: BTreeMap::new(),
            key: Err(None),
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
        self.answered && remote.is_none_or(|remote| !remote.shut)
    }

    /// Whether this device can encrypt for the account now.
    pub fn key(&mut self, key: Result<(), Option<SettingsLock>>) {
        if self.key.is_err() && key.is_ok() {
            // What failed without it is tried at once.
            let writing = self.writing.entry(Kind::Private).or_default();
            (writing.failures, writing.retry_at) = (0, 0);
        }
        self.key = key;
    }

    /// The device just signed in, for `nothing_found`.
    pub fn new_here(&mut self) {
        self.record.new_here = true;
    }

    /// Whether `nothing_found` has still to be decided: the first answer is
    /// in, and it brought no encrypted settings.
    pub fn may_find_nothing(&mut self) -> bool {
        let holds_something = |remote: &Remote| remote.shut || remote.doc.is_some();
        if self.remote.get(&Kind::Private).is_some_and(holds_something) {
            self.record.new_here = false;
        }
        self.record.new_here && self.answered
    }

    /// This device is verified, and the account has no encrypted settings:
    /// said to the user where it has other devices, since a homeserver could
    /// have kept them back.
    pub fn nothing_found(&mut self, other_devices: bool) {
        self.record.new_here = false;
        if other_devices {
            self.record.note = Some(SettingsNote::NothingFound);
        }
    }

    /// The account's encryption identity was reset on this device: what it
    /// knows goes up under the new key. An event it never could read is
    /// evidence that something was chosen, so what it does not know goes to
    /// its careful side, where any choice of a device that comes back wins.
    pub fn identity_reset(&mut self, now: u64) {
        let kind = Kind::Private;
        let Some(remote) = self.remote.get(&kind) else {
            self.record.reset = !self.answered;
            return;
        };
        self.record.reset = false;
        if !remote.shut {
            return;
        }
        self.keep_careful();
        if self.knows_something(kind) {
            self.changed(kind, now + WRITE_AFTER);
        }
    }

    /// Where this device never could read what the account has, its careful
    /// side becomes a choice: what shows is what it writes. The user is told,
    /// once.
    fn keep_careful(&mut self) {
        match self.record.private {
            Seen::Them => return,
            Seen::Gone => {}
            _ => self.record.note = Some(SettingsNote::CarefulAfterReset),
        }
        self.record.private = Seen::Them;
        for key in SettingKey::ALL {
            if let Some(careful) = key.careful() {
                let entries = self.known_mut(key.part());
                let careful = || Entry::new(careful.into(), 0);
                entries.entry(key.name().to_owned()).or_insert_with(careful);
            }
        }
    }

    fn saw(&mut self, kind: Kind, seen: Seen) {
        if kind == Kind::Private {
            self.record.private = seen;
        }
    }

    /// Whether the user may have chosen something this device does not know.
    fn is_careful(&self) -> bool {
        !matches!(self.record.private, Seen::Nothing | Seen::Them)
    }

    /// There are no encrypted settings, or none any more. Where there were
    /// some, which this device could not read, the user is told that they
    /// are not found.
    fn found_none(&mut self) {
        if self.record.private == Seen::Shut {
            self.record.private = Seen::Gone;
            self.record.note = Some(SettingsNote::NothingFound);
        }
    }

    fn knows_something(&self, kind: Kind) -> bool {
        let known = self.record.known.get(&kind);
        known.is_some_and(|known| known.parts.values().any(|entries| !entries.is_empty()))
    }

    /// Whether the event is encrypted for another identity than this device
    /// knows the account to have: one it had before, or a newer one. Before
    /// it is written over, the homeserver is asked which it has now.
    pub fn is_outdated(&self, kind: Kind) -> bool {
        let outdated =
            |remote: &Remote| remote.shut && remote.lock == Some(SettingsLock::OtherIdentity);
        kind == Kind::Private && self.remote.get(&kind).is_some_and(outdated)
    }

    /// The homeserver said what the event `kind` holds: what was read of
    /// it, or why it cannot be. `print` tells the content from another.
    pub fn arrived(&mut self, kind: Kind, read: impl Into<Read>, print: u64, now: u64) {
        if let Some(writing) = self.writing.get_mut(&kind) {
            writing.news = true;
        }
        self.reread(kind, read, print, now);
    }

    /// The same of an event the homeserver said before: this device got the
    /// key to it, or lost it.
    pub fn reread(&mut self, kind: Kind, read: impl Into<Read>, print: u64, now: u64) {
        let remote = self.remote.entry(kind).or_default();
        let (doc, shut, lock) = match read.into() {
            Read::Open(doc) => (doc, false, None),
            Read::Shut(lock) => (None, true, lock),
        };
        if remote.print != print {
            remote.overwrite = false;
        }
        *remote = Remote {
            doc,
            print,
            shut,
            lock,
            overwrite: remote.overwrite,
        };
        self.look_at(kind);
        if kind == Kind::Private && self.record.reset {
            self.identity_reset(now);
        }
        self.settle(now);
    }

    /// Goes by what the homeserver said of an event.
    fn look_at(&mut self, kind: Kind) {
        let remote = self.remote.get(&kind);
        if let Some(doc) = remote.and_then(|remote| remote.doc.clone()) {
            self.take_in(kind, &doc);
        } else if kind == Kind::Private {
            match remote {
                Some(remote) if remote.shut => {
                    if self.record.private != Seen::Them {
                        self.record.private = Seen::Shut;
                    }
                }
                Some(_) => self.found_none(),
                None if self.answered => self.found_none(),
                None => {}
            }
        }
    }

    /// Takes in what the account has of an event.
    fn take_in(&mut self, kind: Kind, doc: &Doc) {
        for (part, ..) in kind.parts() {
            self.take(*part, doc);
        }
        self.saw(kind, Seen::Them);
        self.record.known.entry(kind).or_default().rest = doc.rest.clone();
    }

    /// Whether `theirs` has a careful value that nobody chose (`keep_careful`
    /// of another device) for a setting this device knows to be on its
    /// default: it changes here without the user's doing.
    fn turns_careful(&self, part: SettingsPart, theirs: &Entries) -> bool {
        let ours = self.known(part);
        self.record.private == Seen::Them
            && SettingKey::ALL.iter().any(|key| {
                let new = || ours.is_none_or(|ours| !ours.contains_key(key.name()));
                let written = theirs.get(key.name()).filter(|entry| entry.time == 0);
                let careful = key.careful().filter(|_| key.part() == part);
                careful.is_some()
                    && written.map(|entry| &entry.value) == careful.map(Value::from).as_ref()
                    && new()
            })
    }

    /// Takes in what the account has of one part.
    fn take(&mut self, part: SettingsPart, doc: &Doc) {
        let theirs = doc.parts.get(&part).cloned().unwrap_or_default();
        let known = self.record.known.entry(Kind::of(part)).or_default();
        let ours = known.sets.get(&part);
        let named = doc.sets.get(&part);
        let theirs_stand = match named {
            Some(_) if self.record.giving.contains(&part) => true,
            Some(named) => match ours {
                // An earlier one than this device's: `wanted` puts that back.
                Some(ours) if ours > named => return,
                Some(ours) => ours < named,
                None => false,
            },
            None => false,
        };
        if let Some(named) = named.filter(|_| theirs_stand) {
            if !self.answered {
                // The first sync may bring another yet, and the UI would
                // take these before it hears that they are not its own.
                return;
            }
            // Another device brought its settings at the same moment, and
            // they stand. What this one had is its own now, if anything of
            // it was.
            let had = known.parts.insert(part, theirs).unwrap_or_default();
            known.sets.insert(part, named.clone());
            self.record.giving.remove(&part);
            if !self.record.ours.remove(&part) {
                return;
            }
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
        if self.turns_careful(part, &theirs) {
            self.record.note = Some(SettingsNote::CarefulAfterReset);
        }
        doc::merge(self.known_mut(part), &theirs);
    }

    /// This run's first sync is in: an event that did not come is not there.
    pub fn answered(&mut self, now: u64) {
        self.answered = true;
        self.record.reset = false;
        Kind::ALL.into_iter().for_each(|kind| self.look_at(kind));
        self.settle(now);
    }

    /// The record, which could not be read when this run began, is here.
    pub fn found(&mut self, record: Record, now: u64) {
        let new = Self::new(record, now, self.random);
        self.record = new.record;
        Kind::ALL.into_iter().for_each(|kind| self.look_at(kind));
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
            if self.settled(part) && self.record.private == Seen::NotYet {
                self.saw(Kind::of(part), Seen::Nothing);
            }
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
            if chose {
                self.record.ours.insert(part);
            }
            return Ok(OfferOutcome::Joined);
        }
        if chose {
            self.record.ours.insert(part);
            let kind = Kind::of(part);
            let known = self.record.known.entry(kind).or_default();
            known.sets.remove(&part);
            self.record.giving.insert(part);
            let brought = device.entries.into_iter().filter(|(_, own)| own.chosen);
            *self.known_mut(part) = brought.map(|(name, own)| (name, own.entry)).collect();
            let at = self.write_at(kind, device.later, now);
            self.changed(kind, at);
        }
        Ok(OfferOutcome::Given)
    }

    /// When a change of `kind` is written: soon, or `later`, at a random
    /// moment, but with what is to be written before that.
    fn write_at(&mut self, kind: Kind, later: bool, now: u64) -> u64 {
        if !later {
            return now + WRITE_AFTER;
        }
        let at = now + (self.random)() % LATER_WITHIN;
        let before = self.record.waiting.get(&kind).copied();
        before.map_or(at, |before| at.min(before))
    }

    /// The user changed something of `kind`: written from `at` on, and what
    /// failed before starts over.
    fn changed(&mut self, kind: Kind, at: u64) {
        self.record.waiting.insert(kind, at);
        self.record.repairs.remove(&kind);
        let writing = self.writing.entry(kind).or_default();
        *writing = Writing {
            since: writing.since,
            found: writing.found,
            news: writing.news,
            pause_until: writing.pause_until,
            ..Writing::default()
        };
    }

    /// `later` as in an offer.
    pub fn set(
        &mut self,
        changes: &[SettingChange],
        later: bool,
        now: u64,
    ) -> Result<(), BackendError> {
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
                self.record.ours.insert(part);
                let kind = Kind::of(part);
                let at = self.write_at(kind, later, now);
                self.changed(kind, at);
            }
        }
        Ok(())
    }

    /// Takes what this device has of a part, for the account to have where
    /// it has nothing. Every page keeps its own until this can be said and
    /// the user has chosen: an offer that waits or differs leaves nothing
    /// here.
    pub fn offer(
        &mut self,
        part: SettingsPart,
        values: &[OfferedSetting],
        later: bool,
        now: u64,
    ) -> Result<SettingsOffered, BackendError> {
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
        let answer = |outcome, differs| Ok(SettingsOffered { outcome, differs });
        if part.is_accounts() && self.record.offered.insert(part) {
            // Until now everything was kept on this device: what was noted of
            // the account's settings meanwhile showed nowhere, and nothing
            // came from them.
            let old = [SettingsNote::StartedOver, SettingsNote::NothingFound];
            self.record.note.take_if(|note| old.contains(note));
        }
        if !self.settled(part) {
            return answer(OfferOutcome::Waits, Vec::new());
        }
        // The backend's own question is open: its values are in force.
        if let Some(own) = self.record.device.get(&part).filter(|_| part.is_accounts()) {
            let force = doc::in_force(&own.entries);
            let differs = doc::differs(&device.entries, &force);
            let chose = device.entries.values().any(|own| own.chosen);
            return match chose && !differs.is_empty() {
                true => answer(OfferOutcome::Differs, differs),
                false => answer(OfferOutcome::Joined, Vec::new()),
            };
        }
        match self.unite(part, device, now) {
            Ok(outcome) => answer(outcome, Vec::new()),
            Err((_, differs)) => answer(OfferOutcome::Differs, differs),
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
                } else if part.is_accounts() {
                    self.add_items(part, device.entries, now);
                }
            }
            // The page keeps its own values: only the question ends.
            SettingsChoice::Apart => {
                self.record.device.remove(&part);
            }
            SettingsChoice::Overwrite => {
                let kind = Kind::of(part);
                if let Some(remote) = self.remote.get_mut(&kind)
                    && remote.shut
                {
                    remote.overwrite = true;
                    self.changed(kind, now);
                }
            }
            SettingsChoice::Noted if part.is_private() => self.record.note = None,
            SettingsChoice::Noted => {}
        }
    }

    /// The account gets the items of its lists that only this device had:
    /// going by the account's settings takes no keyword from anybody. One
    /// the account had and lost since stays away.
    fn add_items(&mut self, part: SettingsPart, own: OwnEntries, now: u64) {
        let entries = own.into_iter().map(|(name, own)| (name, own.entry));
        let items: Entries = entries
            .filter(|(name, entry)| {
                dirac_protocol::settings::item_of(name).is_some() && !entry.value.is_null()
            })
            .collect();
        if doc::adds(&items, self.known_mut(part)) {
            doc::merge(self.known_mut(part), &items);
            self.record.ours.insert(part);
            self.changed(Kind::of(part), now + WRITE_AFTER);
        }
    }

    /// Whether the account lacks something this device knows it to have, or
    /// has changed.
    fn wanted(&self, kind: Kind) -> bool {
        let nothing = Remote::default();
        let remote = self.remote.get(&kind).unwrap_or(&nothing);
        if remote.shut {
            // One that does not open with the account's key holds nothing
            // any device wrote.
            let damaged = kind == Kind::Private
                && remote.lock == Some(SettingsLock::Damaged)
                && self.record.private == Seen::Them;
            return remote.overwrite
                || damaged
                || (self.is_outdated(kind) && self.knows_something(kind));
        }
        let Some(known) = self.record.known.get(&kind) else {
            return false;
        };
        let nothing = Doc::default();
        let theirs = remote.doc.as_ref().unwrap_or(&nothing);
        let none = Entries::new();
        known.parts.iter().any(|(part, ours)| {
            let earlier = |ours| theirs.sets.get(part).is_some_and(|theirs| theirs < ours);
            known.sets.get(part).is_some_and(earlier)
                || doc::adds(ours, theirs.parts.get(part).unwrap_or(&none))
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
            let shut = self.remote.get(&kind).is_some_and(|remote| remote.shut);
            if !shut && self.writing.get(&kind).is_none_or(|w| w.since.is_none()) {
                self.record.waiting.remove(&kind);
            }
            self.writing.entry(kind).or_default().repair_at = None;
            return None;
        }
        if (kind == Kind::Private && self.key.is_err()) || self.too_large(kind) {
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
        let of_same = |(found, _): &&(u64, u64)| *found == print;
        let mut same = repairs.found.iter().rev().filter(of_same);
        let again = match (same.next(), same.count() + 1 >= SAME_REPAIRED) {
            (Some((_, latest)), true) => latest + DAY,
            _ => 0,
        };
        Some(at.max(apart).max(again).max(not_before))
    }

    /// The event to write now: what this device knows, or an empty one of
    /// this version where it is to replace one it cannot read. The answer
    /// goes to `written`.
    pub fn write(&mut self, kind: Kind, now: u64) -> Doc {
        if kind == Kind::Private && self.is_careful() {
            self.keep_careful();
        }
        let known = self.record.known.entry(kind).or_default();
        for (part, ..) in kind.parts() {
            if self.record.giving.remove(part) {
                known.sets.insert(*part, doc::set_name(now));
            }
        }
        let writing = self.writing.entry(kind).or_default();
        writing.since = Some(now);
        writing.news = false;
        writing.found = self.remote.get(&kind).map_or(0, |remote| remote.print);
        known.clone()
    }

    /// The session is about to end: what waits is due now, and so is what
    /// was to be put back later. Says of which events; what cannot be written
    /// now is left out.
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
            if !failed && (under_way || self.due_at(kind, now).is_some()) {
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
        let (found, news) = (writing.found, writing.news);
        match result {
            Ok(print) => {
                writing.failures = 0;
                writing.retry_at = 0;
                let (least, most) = REPAIR_AFTER_WRITE;
                let random = self.random;
                writing.repair_at = news.then(|| now + least + random() % (most - least));
                // What the homeserver said meanwhile may be from before the
                // write or from after it. If it was before, it says this
                // write yet; if after, that is what the account has.
                if !news {
                    let remote = Remote {
                        doc: Some(wrote),
                        print,
                        ..Remote::default()
                    };
                    self.remote.insert(kind, remote);
                }
                self.saw(kind, Seen::Them);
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
                        repairs.found.retain(|(_, when)| when + 2 * DAY > now);
                        repairs.found.push((found, now));
                    }
                }
                self.settle(now);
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
            let own = device
                .filter(|_| part.is_accounts())
                .map(|device| doc::in_force(&device.entries));
            let force = own.as_ref().unwrap_or(known);
            let waiting = self.record.waiting.contains_key(&kind);
            let lock = self.remote.get(&kind).and_then(|remote| remote.lock);
            // Nothing there to read, but something to write.
            let key = self.key.err().flatten().filter(|_| waiting);
            let lock = lock.or(key.filter(|_| part.is_private()));
            let of = shown.part_mut(part);
            of.values = doc::values(force);
            of.settled = self.settled(part);
            of.kept = match known.values().any(|entry| !entry.value.is_null()) {
                true => SettingsKept::Something,
                false if of.settled => SettingsKept::Nothing,
                false => SettingsKept::Unknown,
            };
            of.state = device.map_or(SettingsState::Together, |device| device.state);
            of.differs = device
                .filter(|device| device.state != SettingsState::Starting)
                .map(|device| doc::differs(&device.entries, known))
                .unwrap_or_default();
            of.careful = part.is_private() && self.is_careful();
            of.locked = lock;
            of.waiting = waiting;
            of.note = self.record.note.filter(|_| part.is_private());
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
                SettingsPart::YouPrivate => {
                    shown.explore_servers = doc::items(force, EXPLORE_SERVER);
                }
                _ => {}
            }
        }
        shown
    }
}

#[cfg(test)]
mod tests;
