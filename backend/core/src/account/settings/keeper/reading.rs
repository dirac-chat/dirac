//! The record, read as far as this version understands it.
//!
//! A newer version may have written it, and the user went back: a word that
//! is not known here must not cost what stands beside it.

use std::collections::{BTreeMap, BTreeSet};

use dirac_protocol::settings::{SettingsNote, SettingsPart, part_of};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use super::{Device, Doc, Record, Seen, SettingsState};

/// Reads values one by one, and remembers whether one was left out.
struct Reader {
    whole: bool,
}

impl Reader {
    fn one<T: DeserializeOwned>(&mut self, value: Value) -> Option<T> {
        let read = serde_json::from_value(value).ok();
        self.whole &= read.is_some();
        read
    }

    /// A field; the default where it is missing or not understood.
    fn field<T: DeserializeOwned + Default>(
        &mut self,
        from: &mut Map<String, Value>,
        name: &str,
    ) -> T {
        let value = from.remove(name).filter(|value| !value.is_null());
        value.and_then(|value| self.one(value)).unwrap_or_default()
    }

    fn object(&mut self, value: Option<Value>) -> Map<String, Value> {
        match value {
            Some(Value::Object(map)) => map,
            None | Some(Value::Null) => Map::new(),
            Some(_) => {
                self.whole = false;
                Map::new()
            }
        }
    }

    /// The entries of a map that both the name and `read` make sense of.
    fn each<K: DeserializeOwned + Ord, V>(
        &mut self,
        value: Option<Value>,
        read: impl Fn(&mut Self, Value) -> Option<V>,
    ) -> BTreeMap<K, V> {
        let entries = self.object(value);
        entries
            .into_iter()
            .filter_map(|(name, value)| Some((self.one(Value::String(name))?, read(self, value)?)))
            .collect()
    }

    fn set<T: DeserializeOwned + Ord>(&mut self, value: Option<Value>) -> BTreeSet<T> {
        let items: Vec<Value> = value.and_then(|value| self.one(value)).unwrap_or_default();
        items
            .into_iter()
            .filter_map(|item| self.one(item))
            .collect()
    }

    fn doc(&mut self, value: Value) -> Option<Doc> {
        let mut value = self.object(Some(value));
        let parts = self.each(value.remove("parts"), |reader, entries| {
            Some(reader.each(Some(entries), Self::one))
        });
        Some(Doc {
            parts,
            sets: self.each(value.remove("sets"), Self::one),
            rest: self.object(value.remove("rest")),
        })
    }

    fn device(&mut self, value: Value) -> Option<Device> {
        let mut value = self.object(Some(value));
        let state = value.remove("state").and_then(|state| self.one(state));
        Some(Device {
            // What it is that this device goes by its own values for is not
            // known: they stay, and the user is asked.
            state: state.unwrap_or(SettingsState::Undecided),
            entries: self.each(value.remove("entries"), Self::one),
            later: self.field(&mut value, "later"),
        })
    }
}

/// Whether an entry can stand in `part`. One of another version may be there
/// that knew the name elsewhere, or not at all; it must not take an encrypted
/// setting into an open event, nor what stood in an open one into those.
fn belongs(name: &str, part: SettingsPart) -> bool {
    part_of(name).is_none_or(|its| its == part)
}

impl Record {
    /// The record of a device that lost the one it had.
    pub fn started_over() -> Self {
        Self {
            note: Some(SettingsNote::StartedOver),
            ..Self::default()
        }
    }

    /// Reads what was stored of a record, and says whether that was all of
    /// it.
    pub fn read(stored: Value) -> (Self, bool) {
        if !stored.is_object() {
            return (Self::started_over(), false);
        }
        let mut reader = Reader { whole: true };
        let from = &mut reader.object(Some(stored));
        let private = from.remove("private").map(|seen| reader.one(seen));
        let mut record = Self {
            known: reader.each(from.remove("known"), Reader::doc),
            device: reader.each(from.remove("device"), Reader::device),
            waiting: reader.each(from.remove("waiting"), Reader::one),
            repairs: reader.each(from.remove("repairs"), Reader::one),
            offered: reader.set(from.remove("offered")),
            giving: reader.set(from.remove("giving")),
            ours: reader.set(from.remove("ours")),
            private: match private {
                // Something was seen of them, and what is not known.
                Some(seen) => seen.unwrap_or(Seen::Shut),
                None => Seen::NotYet,
            },
            note: reader.field(from, "note"),
            new_here: reader.field(from, "new_here"),
            reset: reader.field(from, "reset"),
        };
        for doc in record.known.values_mut() {
            for (part, entries) in &mut doc.parts {
                entries.retain(|name, _| belongs(name, *part));
            }
        }
        for (part, device) in &mut record.device {
            device.entries.retain(|name, _| belongs(name, *part));
        }
        (record, reader.whole && from.is_empty())
    }
}
