//! What the desktop app's page keeps between starts (its `localStorage`:
//! settings, drafts, the texts it shows while a room loads), kept by the
//! backend in its own data folder instead of the webview's.
//!
//! The webview keeps its storage in a file of its own, in the clear, beside
//! the backend's folder. Kept here it is one more SQLite file of that
//! folder: an SQLCipher file under the store key's key for the stores
//! (`StoreKey::sdk_stores`) when the folder has a key, and converted with
//! the rest of the folder (`store_conversion`) when a start finds a key for
//! a folder kept in the clear.

use std::{path::Path, sync::Mutex};

use rusqlite::{Connection, OptionalExtension as _};

/// Where the page's storage is, in the data folder.
pub const DIR: &str = "page";
/// Its file, in `DIR`.
pub const FILE: &str = "storage.sqlite3";

/// The page's storage, open.
pub struct PageStorage {
    conn: Mutex<Connection>,
}

/// A change to the page's storage: an item set, or removed when `value` is
/// None.
pub type Change = (String, Option<String>);

impl PageStorage {
    /// Opens the page's storage in the data folder `root`, encrypted with
    /// `key` (`StoreKey::sdk_stores`) or, without one, in the clear. Made
    /// when there is none.
    pub fn open(root: &Path, key: Option<&[u8; 32]>) -> Result<Self, String> {
        let dir = root.join(DIR);
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("could not make {}: {e}", dir.display()))?;
        let conn = crate::store_conversion::open_database(&dir.join(FILE), key)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA cache_size = -256;
             PRAGMA journal_size_limit = 2097152;
             CREATE TABLE IF NOT EXISTS items (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);",
        )
        .map_err(|e| format!("could not open the page's storage: {e}"))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Every item kept.
    pub fn load(&self) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().unwrap();
        let mut statement = conn
            .prepare("SELECT key, value FROM items")
            .map_err(|e| e.to_string())?;
        statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .and_then(|rows| rows.collect())
            .map_err(|e| format!("could not read the page's storage: {e}"))
    }

    /// One item, if kept.
    pub fn get(&self, key: &str) -> Result<Option<String>, String> {
        self.conn
            .lock()
            .unwrap()
            .query_row("SELECT value FROM items WHERE key = ?1", [key], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())
    }

    /// Applies `changes` in order, after removing every item when `clear`:
    /// all of them or, failing, none.
    pub fn write(&self, clear: bool, changes: &[Change]) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let failed = |e: rusqlite::Error| format!("could not write the page's storage: {e}");
        let transaction = conn.transaction().map_err(failed)?;
        if clear {
            transaction
                .execute("DELETE FROM items", [])
                .map_err(failed)?;
        }
        for (key, value) in changes {
            match value {
                Some(value) => transaction.execute(
                    "INSERT INTO items (key, value) VALUES (?1, ?2)
                     ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                    (key, value),
                ),
                None => transaction.execute("DELETE FROM items WHERE key = ?1", [key]),
            }
            .map_err(failed)?;
        }
        transaction.commit().map_err(failed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of its own under the system's temporary folder, gone when
    /// dropped.
    struct Dir(std::path::PathBuf);
    impl Dir {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn dir() -> Dir {
        let path = std::env::temp_dir().join(format!(
            "dirac-page-storage-test-{}",
            crate::util::random_id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Dir(path)
    }

    #[test]
    fn items_set_and_removed_are_kept_between_opens() {
        let root = dir();
        let key = [7u8; 32];
        {
            let storage = PageStorage::open(root.path(), Some(&key)).unwrap();
            storage
                .write(
                    false,
                    &[
                        ("settings".into(), Some("{\"a\":1}".into())),
                        ("draft".into(), Some("half a sentence".into())),
                        ("settings".into(), Some("{\"a\":2}".into())),
                    ],
                )
                .unwrap();
            storage.write(false, &[("draft".into(), None)]).unwrap();
        }
        let storage = PageStorage::open(root.path(), Some(&key)).unwrap();
        assert_eq!(
            storage.load().unwrap(),
            vec![("settings".to_owned(), "{\"a\":2}".to_owned())]
        );
        storage
            .write(true, &[("other".into(), Some("x".into()))])
            .unwrap();
        assert_eq!(storage.get("settings").unwrap(), None);
        assert_eq!(storage.get("other").unwrap().as_deref(), Some("x"));
    }

    /// The page's texts are not on disk in the clear, and the storage does
    /// not open without its key.
    #[test]
    fn with_a_key_nothing_is_on_disk_in_the_clear() {
        let root = dir();
        let key = [9u8; 32];
        let text = "a draft nobody may read on disk";
        {
            let storage = PageStorage::open(root.path(), Some(&key)).unwrap();
            storage
                .write(false, &[("draft".into(), Some(text.into()))])
                .unwrap();
        }
        let dir = root.path().join(DIR);
        for entry in std::fs::read_dir(&dir).unwrap() {
            let bytes = std::fs::read(entry.unwrap().path()).unwrap();
            assert!(!bytes.windows(text.len()).any(|w| w == text.as_bytes()));
            assert!(!bytes.starts_with(b"SQLite format 3\0"));
        }
        assert!(PageStorage::open(root.path(), Some(&[1u8; 32])).is_err());
        assert!(PageStorage::open(root.path(), None).is_err());
        let storage = PageStorage::open(root.path(), Some(&key)).unwrap();
        assert_eq!(storage.get("draft").unwrap().as_deref(), Some(text));
    }

    /// Kept in the clear, the storage is one more database a conversion
    /// encrypts.
    #[test]
    fn a_storage_kept_in_the_clear_is_encrypted_with_its_folder() {
        let root = dir();
        let text = "settings kept before there was a key";
        {
            let storage = PageStorage::open(root.path(), None).unwrap();
            storage
                .write(false, &[("settings".into(), Some(text.into()))])
                .unwrap();
        }
        assert!(crate::store_conversion::has_data(root.path()));
        let key = crate::store_key::StoreKey::generate().unwrap();
        let converted = crate::store_conversion::encrypt_folder(root.path(), &key).unwrap();
        assert_eq!(converted.databases, 1);
        let storage = PageStorage::open(root.path(), Some(&key.sdk_stores())).unwrap();
        assert_eq!(storage.get("settings").unwrap().as_deref(), Some(text));
    }
}
