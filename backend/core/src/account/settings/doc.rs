//! What an event of the settings holds, and how two of them become one.
//!
//! Every setting is an entry with the time it was changed; the later entry
//! wins. The result is the same whatever arrives first and however often,
//! so devices that have seen the same changes agree, and one that finds
//! nothing of its own missing in the account has nothing to write.
//!
//! What arrives was written by another version of Dirac, by a homeserver or
//! by anyone who once had an access token: each entry is judged by itself.

use std::{
    cmp,
    collections::BTreeMap,
    sync::atomic::{AtomicU64, Ordering},
};

use dirac_protocol::settings::{
    EXPLORE_SERVER, KEYWORD, LISTS, SettingKey, SettingsLock, SettingsPart, item_of, part_of,
};
use matrix_sdk::ruma::ServerName;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// The form of the events this version writes. It rises only for one that
/// earlier versions cannot read.
const VERSION: u64 = 1;
/// The largest event, as JSON.
pub(super) const MAX_EVENT: usize = 64 * 1024;
/// The most a newer version's settings may take of it. An event with more is
/// ignored as a whole: trimmed, it would lose a newer version's settings.
const MAX_UNKNOWN: usize = 32 * 1024;
/// The longest text in a value, and the longest item of a list, in
/// characters.
const MAX_TEXT: usize = 200;
/// The largest value of one setting, as JSON.
const MAX_VALUE: usize = 1024;
pub(super) const MAX_KEYWORDS: usize = 500;
pub(super) const MAX_SERVERS: usize = 100;
/// How many removed items of a list are kept, so that a device that was away
/// does not bring them back.
const REMOVED_KEPT: usize = 200;
/// How far ahead of this device's clock an entry may be. One written with a
/// time nothing can beat could never be changed again.
const AHEAD_MS: u64 = 366 * 24 * 60 * 60 * 1000;
/// How long a clock from before this was built goes on from that day.
const WRONG_FOR: u64 = 30 * 24 * 60 * 60 * 1000;

/// The account data events the settings are kept in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Kind {
    Preferences,
    Account,
    Private,
}

impl Kind {
    pub const ALL: [Kind; 3] = [Kind::Preferences, Kind::Account, Kind::Private];

    pub fn event_type(self) -> &'static str {
        match self {
            Kind::Preferences => "chat.dirac.preferences",
            Kind::Account => "chat.dirac.account_settings",
            Kind::Private => "chat.dirac.private",
        }
    }

    pub fn from_type(event_type: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|kind| kind.event_type() == event_type)
    }

    pub fn of(part: SettingsPart) -> Self {
        match part {
            SettingsPart::You => Kind::Preferences,
            SettingsPart::Account => Kind::Account,
            SettingsPart::YouPrivate | SettingsPart::AccountPrivate => Kind::Private,
        }
    }

    /// The parts it holds, with the name in it of each and of its set.
    pub fn parts(self) -> &'static [(SettingsPart, &'static str, &'static str)] {
        match self {
            Kind::Preferences => &[(SettingsPart::You, "s", "set")],
            Kind::Account => &[(SettingsPart::Account, "s", "set")],
            Kind::Private => &[
                (SettingsPart::YouPrivate, "you", "youSet"),
                (SettingsPart::AccountPrivate, "account", "accountSet"),
            ],
        }
    }
}

/// One setting. Its content is the user's: it has no `Debug` outside tests.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(Debug))]
pub(super) struct Entry {
    /// Null for the default, and for an item of a list that was removed.
    #[serde(rename = "v")]
    pub value: Value,
    /// When it was changed, in milliseconds since the epoch; 0 for a value
    /// carried over from before settings had times.
    #[serde(rename = "t")]
    pub time: u64,
    /// What a newer version added to it.
    #[serde(flatten)]
    rest: Map<String, Value>,
}

impl Entry {
    pub fn new(value: Value, time: u64) -> Self {
        Self {
            value,
            time,
            rest: Map::new(),
        }
    }

    /// Whether it is later than `other`. At the same time the careful value
    /// of a private setting is, otherwise the greater one as text, so that
    /// every device takes the same.
    fn beats(&self, name: &str, other: &Entry) -> bool {
        let careful = SettingKey::from_name(name)
            .and_then(SettingKey::careful)
            .map(Value::from);
        let side = |entry: &Entry| careful.as_ref() == Some(&entry.value);
        self.time
            .cmp(&other.time)
            .then_with(|| side(self).cmp(&side(other)))
            .then_with(|| canonical(&self.value).cmp(&canonical(&other.value)))
            .then_with(|| {
                canonical(&Value::Object(self.rest.clone()))
                    .cmp(&canonical(&Value::Object(other.rest.clone())))
            })
            == cmp::Ordering::Greater
    }
}

/// The settings of one part, by name: those this version knows, and those
/// of newer ones, which are kept and written back as they are.
pub(super) type Entries = BTreeMap<String, Entry>;

/// The content of an event, readable.
#[derive(Clone, Default, PartialEq, Serialize)]
#[cfg_attr(test, derive(Debug))]
pub(super) struct Doc {
    pub parts: BTreeMap<SettingsPart, Entries>,
    /// A name (`set_name`) for the settings a device brought along when the
    /// account had none, by part. Two devices may do that in the same
    /// moment: what they brought is then two sets, which are compared and
    /// never mixed, and the one with the later name stands, whichever a
    /// device hears of first.
    pub sets: BTreeMap<SettingsPart, String>,
    /// What a newer version added beside the parts.
    pub rest: Map<String, Value>,
}

/// `value` as text that is the same on every device.
pub(super) fn canonical(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut names: Vec<_> = map.iter().collect();
            names.sort_by_key(|(name, _)| *name);
            let inner: Vec<String> = names
                .into_iter()
                .map(|(name, value)| format!("{}:{}", Value::from(name.as_str()), canonical(value)))
                .collect();
            format!("{{{}}}", inner.join(","))
        }
        Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonical).collect();
            format!("[{}]", inner.join(","))
        }
        other => other.to_string(),
    }
}

/// Whether an account keeps `value`: short, and without fractions, which
/// one homeserver writes otherwise than the next.
fn keeps(value: &Value) -> bool {
    fn plain(value: &Value) -> bool {
        match value {
            Value::Null | Value::Bool(_) => true,
            Value::Number(number) => number.is_i64() || number.is_u64(),
            Value::String(text) => text.chars().count() <= MAX_TEXT,
            Value::Array(items) => items.iter().all(plain),
            Value::Object(map) => map.values().all(plain),
        }
    }
    plain(value) && value.to_string().len() <= MAX_VALUE
}

/// Whether `value` can be the setting `name`, which this version knows.
pub(super) fn valid(name: &str, value: &Value) -> bool {
    match item_of(name) {
        Some((list, item)) => {
            !item.is_empty()
                && item.chars().count() <= MAX_TEXT
                && (list != EXPLORE_SERVER || ServerName::parse(item).is_ok())
                && matches!(value, Value::Null | Value::Bool(true))
        }
        None => keeps(value),
    }
}

/// Whether a list has more items than an account keeps.
pub(super) fn too_many(entries: &Entries) -> bool {
    [(KEYWORD, MAX_KEYWORDS), (EXPLORE_SERVER, MAX_SERVERS)]
        .into_iter()
        .any(|(list, most)| {
            let items = entries
                .iter()
                .filter(|(name, entry)| name.starts_with(list) && !entry.value.is_null());
            items.count() > most
        })
}

/// The day this was built, in milliseconds since the epoch.
fn built() -> u64 {
    env!("DIRAC_CORE_BUILT_DAY").parse::<u64>().unwrap_or(0) * 24 * 60 * 60 * 1000
}

/// The time by this device's clock, which is never before the day this was
/// built: some devices start in 1970.
pub(super) fn now() -> u64 {
    static FIRST: AtomicU64 = AtomicU64::new(u64::MAX);
    time(crate::util::now_ms(), built(), &FIRST)
}

/// `clock`, or for one from before `built` that day with what passed since
/// the `first` such reading: what is due in two seconds has to become due.
pub(super) fn time(clock: u64, built: u64, first: &AtomicU64) -> u64 {
    if clock >= built {
        return clock;
    }
    let first = first.fetch_min(clock, Ordering::Relaxed).min(clock);
    // Set from one wrong time to another it does not get years ahead.
    built + (clock - first) % WRONG_FOR
}

/// Whether nothing written until now can have this time.
fn void(time: u64, now: u64) -> bool {
    time > now.saturating_add(AHEAD_MS)
}

/// How many digits (0 to z) of a set's name say when it was written, enough
/// for some thousand years; the rest is random.
const WHEN: usize = 9;

/// A name for a set that is written first at `now`: of two, the one written
/// later is the greater.
pub(super) fn set_name(now: u64) -> String {
    let mut left = now;
    let mut when = [0; WHEN];
    for digit in when.iter_mut().rev() {
        *digit = (left % 36) as u32;
        left /= 36;
    }
    let when = when
        .into_iter()
        .filter_map(|digit| char::from_digit(digit, 36));
    when.chain(crate::util::random_id().chars())
        .take(16)
        .collect()
}

/// Whether `name` is one a set can have by `now`. One with a time nothing
/// can beat would stand for ever.
pub(super) fn is_set_name(name: &str, now: u64) -> bool {
    crate::util::is_random_id(name)
        && name
            .get(..WHEN)
            .and_then(|when| u64::from_str_radix(when, 36).ok())
            .is_some_and(|when| !void(when, now))
}

impl Doc {
    /// Reads what an event holds: its content, or a private event's once
    /// opened. `None` where it holds nothing any version wrote. What cannot
    /// be an entry of this event is left out, a setting of another part
    /// above all: a private one that stands in an open event was put there
    /// by whoever can write that.
    pub fn read(kind: Kind, content: &str, now: u64) -> Result<Option<Self>, SettingsLock> {
        if content.len() > MAX_EVENT {
            return Err(SettingsLock::TooLarge);
        }
        let Ok(Value::Object(mut content)) = serde_json::from_str::<Value>(content) else {
            return Ok(None);
        };
        match content.remove("v").as_ref().and_then(Value::as_u64) {
            Some(VERSION) => {}
            Some(newer) if newer > VERSION => return Err(SettingsLock::NewerDirac),
            _ => return Ok(None),
        }
        let mut unknown = 0;
        let mut parts = BTreeMap::new();
        let mut sets = BTreeMap::new();
        for (part, field, set) in kind.parts() {
            if let Some(Value::String(set)) = content.remove(*set)
                && is_set_name(&set, now)
            {
                sets.insert(*part, set);
            }
            let mut entries = Entries::new();
            if let Some(Value::Object(said)) = content.remove(*field) {
                for (name, entry) in said {
                    let size = name.len() + entry.to_string().len();
                    let Ok(entry) = serde_json::from_value::<Entry>(entry) else {
                        continue;
                    };
                    if void(entry.time, now) {
                        continue;
                    }
                    match part_of(&name) {
                        Some(its) if its != *part || !valid(&name, &entry.value) => continue,
                        Some(_) => {}
                        None => unknown += size,
                    }
                    entries.insert(name, entry);
                }
            }
            parts.insert(*part, entries);
        }
        if unknown + Value::Object(content.clone()).to_string().len() > MAX_UNKNOWN {
            return Err(SettingsLock::TooLarge);
        }
        Ok(Some(Self {
            parts,
            sets,
            rest: content,
        }))
    }

    /// The event's content, or a private event's before it is sealed;
    /// `None` when it is larger than any version takes.
    pub fn content(&self, kind: Kind) -> Option<Value> {
        let mut content = self.rest.clone();
        content.insert("v".to_owned(), VERSION.into());
        for (part, field, set) in kind.parts() {
            if let Some(name) = self.sets.get(part) {
                content.insert((*set).to_owned(), name.as_str().into());
            }
            let entries = self.parts.get(part);
            content.insert(
                (*field).to_owned(),
                json!(entries.cloned().unwrap_or_default()),
            );
        }
        let content = Value::Object(content);
        let most = match kind {
            Kind::Private => super::seal::MAX_TEXT,
            _ => MAX_EVENT,
        };
        (content.to_string().len() <= most).then_some(content)
    }
}

/// Adds what `from` has later.
pub(super) fn merge(into: &mut Entries, from: &Entries) {
    for (name, entry) in from {
        match into.get(name) {
            Some(known) if !entry.beats(name, known) => {}
            _ => {
                into.insert(name.clone(), entry.clone());
            }
        }
    }
    trim(into);
}

/// Drops the removed items of lists beyond the latest ones.
fn trim(entries: &mut Entries) {
    for (list, _) in LISTS {
        let mut removed: Vec<(u64, String)> = entries
            .iter()
            .filter(|(name, entry)| name.starts_with(list) && entry.value.is_null())
            .map(|(name, entry)| (entry.time, name.clone()))
            .collect();
        if removed.len() <= REMOVED_KEPT {
            continue;
        }
        removed.sort_by(|a, b| b.cmp(a));
        for (_, name) in removed.drain(REMOVED_KEPT..) {
            entries.remove(&name);
        }
    }
}

/// Whether `mine` has something that `theirs` lacks. A default nobody there
/// says otherwise is nothing.
pub(super) fn adds(mine: &Entries, theirs: &Entries) -> bool {
    mine.iter().any(|(name, entry)| match theirs.get(name) {
        Some(their) => entry.beats(name, their),
        None => !entry.value.is_null(),
    })
}

/// Gives entries with a time nothing can have yet the present one: they are
/// this device's own, from when its clock was wrong.
pub(super) fn redate(entries: &mut Entries, now: u64) {
    for entry in entries.values_mut() {
        redate_one(entry, now);
    }
}

pub(super) fn redate_one(entry: &mut Entry, now: u64) {
    if void(entry.time, now) {
        entry.time = now;
    }
}

/// A change by the user at `at`: later than what it changes, whatever the
/// clocks say. Says whether it changes anything.
pub(super) fn change(entries: &mut Entries, name: &str, value: Value, at: u64) -> bool {
    let known = entries.get(name);
    if known.map_or(&Value::Null, |entry| &entry.value) == &value {
        return false;
    }
    let time = known.map_or(at, |entry| at.max(entry.time + 1));
    entries.insert(name.to_owned(), Entry::new(value, time));
    trim(entries);
    true
}

/// The items of `list`, in the order they were added.
pub(super) fn items(entries: &Entries, list: &str) -> Vec<String> {
    let mut items: Vec<(u64, &str)> = entries
        .iter()
        .filter(|(_, entry)| !entry.value.is_null())
        .filter_map(|(name, entry)| Some((entry.time, name.strip_prefix(list)?)))
        .collect();
    items.sort_unstable();
    items.into_iter().map(|(_, item)| item.to_owned()).collect()
}

/// The values this version knows but for the items of lists; a default is
/// absent.
pub(super) fn values(entries: &Entries) -> BTreeMap<String, Value> {
    entries
        .iter()
        .filter(|(name, entry)| !entry.value.is_null() && SettingKey::from_name(name).is_some())
        .map(|(name, entry)| (name.clone(), entry.value.clone()))
        .collect()
}

/// A value of this device's own, beside what the account has.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(Debug))]
pub(super) struct Own {
    #[serde(flatten)]
    pub entry: Entry,
    /// It differs from the default, or the user is known to have chosen it.
    pub chosen: bool,
}

pub(super) type OwnEntries = BTreeMap<String, Own>;

/// What a device goes by that has values of its own.
pub(super) fn in_force(own: &OwnEntries) -> Entries {
    own.iter()
        .map(|(name, own)| (name.clone(), own.entry.clone()))
        .collect()
}

/// The names in which this device and the account differ.
pub(super) fn differs(own: &OwnEntries, theirs: &Entries) -> Vec<String> {
    let their = |name: &str| {
        theirs
            .get(name)
            .map(|entry| &entry.value)
            .filter(|value| !value.is_null())
    };
    let mut names: Vec<String> = own
        .iter()
        .filter(|(name, own)| match their(name) {
            Some(value) => *value != own.entry.value,
            None => own.chosen && !own.entry.value.is_null(),
        })
        .map(|(name, _)| name.clone())
        .collect();
    // An item of a list of the account's that this device never offered.
    names.extend(
        theirs
            .keys()
            .filter(|name| item_of(name).is_some() && !own.contains_key(*name))
            .filter(|name| their(name).is_some())
            .cloned(),
    );
    names.sort();
    names
}

#[cfg(test)]
mod tests;
