//! What the desktop app's page writes down when the user sends something,
//! until the backend's send queue has it: the text, and the files as they
//! were picked, in the clear.
//!
//! The webview's own database would be a file in the clear. Kept here it is
//! one more SQLite file of the data folder, beside the page's storage
//! (`page_storage`): an SQLCipher file when the folder has a key, and
//! converted with the rest of the folder when a start finds one later. What
//! the entries mean, and when they go, is the page's to say
//! (`web/src/app/state/outbox/journal.ts`).

use std::{path::Path, sync::Mutex};

use rusqlite::{Connection, OptionalExtension as _, TransactionBehavior};
use serde::{Deserialize, Serialize};

/// Its file, in the page's folder (`page_storage::DIR`).
pub const FILE: &str = "submissions.sqlite3";

/// The journal, open.
pub struct PageJournal {
    conn: Mutex<Connection>,
}

/// Everything in the journal but the files' contents.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct Kept {
    pub records: Vec<(String, String)>,
    /// Sign-ins that ended.
    pub retired: Vec<(String, String)>,
    /// The files kept, by key.
    pub files: Vec<String>,
}

/// Where a change goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Place {
    Records,
    Retired,
    /// A file is written in parts (`put_part`) and only removed here.
    Files,
}

/// An entry set, or removed when `value` is None.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Change {
    pub place: Place,
    pub key: String,
    pub value: Option<String>,
}

fn failed(error: rusqlite::Error) -> String {
    format!("could not write what is being sent down: {error}")
}

impl PageJournal {
    /// Opens the journal in the data folder `root`, encrypted with `key`
    /// (`StoreKey::sdk_stores`) or, without one, in the clear. Made when
    /// there is none.
    pub fn open(root: &Path, key: Option<&[u8; 32]>) -> Result<Self, String> {
        let dir = root.join(crate::page_storage::DIR);
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("could not make {}: {e}", dir.display()))?;
        let conn = crate::store_conversion::open_database(&dir.join(FILE), key)?;
        // Files of up to hundreds of megabytes come and go: the space they
        // took is given back.
        conn.execute_batch(
            "PRAGMA auto_vacuum = FULL;
             PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA cache_size = -256;
             PRAGMA journal_size_limit = 2097152;
             CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS retired (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS parts (file TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (file, part));",
        )
        .map_err(|e| format!("could not open what was being sent: {e}"))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn load(&self) -> Result<Kept, String> {
        let mut conn = self.conn.lock().unwrap();
        let mut read = || -> rusqlite::Result<Kept> {
            let transaction = conn.transaction()?;
            let pairs = |sql: &str| -> rusqlite::Result<Vec<(String, String)>> {
                transaction
                    .prepare(sql)?
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect()
            };
            Ok(Kept {
                records: pairs("SELECT key, value FROM records ORDER BY key")?,
                retired: pairs("SELECT key, value FROM retired ORDER BY key")?,
                files: transaction
                    .prepare("SELECT DISTINCT file FROM parts ORDER BY file")?
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<_>>()?,
            })
        };
        read().map_err(|e| format!("could not read what was being sent: {e}"))
    }

    /// Writes one part of a file; the first part starts the file anew. The
    /// file counts once its record is written (`apply`): one without a
    /// record is removed by the page.
    pub fn put_part(&self, file: &str, part: u32, data: &[u8]) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(failed)?;
        if part == 0 {
            transaction
                .execute("DELETE FROM parts WHERE file = ?1", [file])
                .map_err(failed)?;
        }
        transaction
            .execute(
                "INSERT INTO parts (file, part, data) VALUES (?1, ?2, ?3)",
                (file, part, data),
            )
            .map_err(failed)?;
        transaction.commit().map_err(failed)
    }

    /// One part of a file, or None past its last.
    pub fn part(&self, file: &str, part: u32) -> Result<Option<Vec<u8>>, String> {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT data FROM parts WHERE file = ?1 AND part = ?2",
                (file, part),
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("could not read a file that was being sent: {e}"))
    }

    /// Applies `changes` in order: all of them or, failing, none.
    pub fn apply(&self, changes: &[Change]) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(failed)?;
        for Change { place, key, value } in changes {
            let (table, column) = match place {
                Place::Records => ("records", "key"),
                Place::Retired => ("retired", "key"),
                Place::Files => ("parts", "file"),
            };
            match (place, value) {
                (Place::Files, Some(_)) => {
                    return Err("a file is written in parts".to_owned());
                }
                (_, Some(value)) => transaction.execute(
                    &format!("INSERT OR REPLACE INTO {table} (key, value) VALUES (?1, ?2)"),
                    (key, value),
                ),
                (_, None) => {
                    transaction.execute(&format!("DELETE FROM {table} WHERE {column} = ?1"), [key])
                }
            }
            .map_err(failed)?;
        }
        transaction.commit().map_err(failed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(std::path::PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn dir() -> Dir {
        let path = std::env::temp_dir().join(format!(
            "dirac-page-journal-test-{}",
            crate::util::random_id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Dir(path)
    }

    fn set(place: Place, key: &str, value: &str) -> Change {
        Change {
            place,
            key: key.into(),
            value: Some(value.into()),
        }
    }
    fn gone(place: Place, key: &str) -> Change {
        Change {
            place,
            key: key.into(),
            value: None,
        }
    }

    #[test]
    fn records_and_files_are_kept_between_opens_until_removed() {
        let root = dir();
        let key = [7u8; 32];
        {
            let journal = PageJournal::open(&root.0, Some(&key)).unwrap();
            journal.put_part("f", 0, b"an older, longer try").unwrap();
            journal.put_part("f", 1, b"of it").unwrap();
            // The first part starts the file anew.
            journal.put_part("f", 0, b"one").unwrap();
            journal.put_part("f", 1, b"two").unwrap();
            journal
                .apply(&[
                    set(Place::Records, "r", "{}"),
                    set(Place::Retired, "s", "1"),
                ])
                .unwrap();
        }
        let journal = PageJournal::open(&root.0, Some(&key)).unwrap();
        assert_eq!(
            journal.load().unwrap(),
            Kept {
                records: vec![("r".into(), "{}".into())],
                retired: vec![("s".into(), "1".into())],
                files: vec!["f".into()],
            }
        );
        assert_eq!(journal.part("f", 0).unwrap().as_deref(), Some(&b"one"[..]));
        assert_eq!(journal.part("f", 1).unwrap().as_deref(), Some(&b"two"[..]));
        assert_eq!(journal.part("f", 2).unwrap(), None);
        // All of the changes or none.
        assert!(
            journal
                .apply(&[gone(Place::Records, "r"), set(Place::Files, "f", "x")])
                .is_err()
        );
        assert_eq!(journal.load().unwrap().records.len(), 1);
        journal
            .apply(&[
                gone(Place::Records, "r"),
                gone(Place::Files, "f"),
                gone(Place::Retired, "s"),
            ])
            .unwrap();
        assert_eq!(journal.load().unwrap(), Kept::default());
    }

    /// Neither the text nor a file is on disk in the clear, and a journal
    /// kept in the clear is encrypted with its folder.
    #[test]
    fn with_a_key_nothing_is_on_disk_in_the_clear() {
        let root = dir();
        let secret = "what nobody may read on disk";
        let on_disk = || {
            std::fs::read_dir(root.0.join(crate::page_storage::DIR))
                .unwrap()
                .any(|entry| {
                    let bytes = std::fs::read(entry.unwrap().path()).unwrap();
                    bytes.windows(secret.len()).any(|w| w == secret.as_bytes())
                })
        };
        let write = |journal: &PageJournal, name: &str| {
            journal.put_part(name, 0, secret.as_bytes()).unwrap();
            journal.apply(&[set(Place::Records, name, secret)]).unwrap();
        };
        write(&PageJournal::open(&root.0, None).unwrap(), "before");
        assert!(on_disk());
        let key = crate::store_key::StoreKey::generate().unwrap();
        let converted = crate::store_conversion::encrypt_folder(&root.0, &key).unwrap();
        assert_eq!(converted.databases, 1);
        assert!(PageJournal::open(&root.0, None).is_err());
        let journal = PageJournal::open(&root.0, Some(&key.sdk_stores())).unwrap();
        write(&journal, "after");
        assert_eq!(journal.load().unwrap().files, ["after", "before"]);
        assert!(!on_disk());
        drop(journal);
        assert!(!on_disk());
    }
}
