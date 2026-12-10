//! The store key: what the accounts' stores, their search indexes and the
//! saved sessions are encrypted with, read from a file the owner keeps
//! apart from the data (`DIRAC_SERVER_STORE_KEY_FILE`).
//!
//! The data folder records whether its data was made with a key, and which
//! (`store-key.json`, which holds a value derived from the key, never the
//! key). A start that does not match is refused: data made with a key is
//! not opened without it or with another, and data made without one is not
//! opened with one, since nothing in it would be encrypted.

use std::path::Path;

use dirac_core::store_key::StoreKey;
use serde::{Deserialize, Serialize};

/// The file in the data folder that records how its data is kept.
pub const MARKER: &str = "store-key.json";

#[derive(Serialize, Deserialize)]
struct Marker {
    /// Whether the data is encrypted with a store key.
    keyed: bool,
    /// The key's check value (`StoreKey::check_value`), when it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    check: Option<String>,
}

/// Reads the store key from `path`.
pub fn read(path: &Path) -> Result<StoreKey, String> {
    let text = zeroize::Zeroizing::new(
        std::fs::read_to_string(path)
            .map_err(|e| format!("could not read the store key from {}: {e}", path.display()))?,
    );
    #[cfg(unix)]
    if let Ok(meta) = std::fs::metadata(path) {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            tracing::warn!(file = %path.display(), "the store key file can be read by others than its owner");
        }
    }
    StoreKey::from_hex(&text).map_err(|e| format!("{} holds no store key: {e}", path.display()))
}

/// Writes a new store key to `path`, which must not exist yet.
pub fn make(path: &Path) -> Result<(), String> {
    let key = StoreKey::generate()?;
    let text = zeroize::Zeroizing::new(format!("{}\n", *key.to_hex()));
    crate::auth::write_private(path, &text, true)
        .map_err(|e| format!("could not write a store key to {}: {e}", path.display()))
}

/// Checks that `key` is the key the data in `data_dir` was made with, or
/// that there is none on both sides, and records it for data that is new.
/// `key_file` only names the file in what is said.
pub fn check(
    data_dir: &Path,
    key: Option<&StoreKey>,
    key_file: Option<&Path>,
) -> Result<(), String> {
    let marker_path = data_dir.join(MARKER);
    let marker = match std::fs::read_to_string(&marker_path) {
        Ok(text) => Some(
            serde_json::from_str::<Marker>(&text)
                .map_err(|e| format!("could not read {}: {e}", marker_path.display()))?,
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("could not read {}: {e}", marker_path.display())),
    };
    let key_file = key_file.map_or_else(|| "the key file".to_owned(), |f| f.display().to_string());
    let data = data_dir.display();
    let recorded = marker.is_some();
    let fresh = Marker {
        keyed: key.is_some(),
        check: key.map(StoreKey::check_value),
    };
    let (marker, record) = match marker {
        // A folder that holds nothing yet may start being encrypted.
        Some(Marker { keyed: false, .. }) if key.is_some() && !has_data(data_dir) => {
            tracing::info!("the data folder holds nothing yet: its data will be encrypted");
            (fresh, true)
        }
        Some(marker) => (marker, false),
        // Data from before the server recorded this was made without a key.
        None if has_data(data_dir) => (
            Marker {
                keyed: false,
                check: None,
            },
            true,
        ),
        None => (fresh, true),
    };
    match (marker.keyed, key) {
        (true, None) => {
            return Err(format!(
                "the data in {data} is encrypted with a store key, and none is given: set \
                 DIRAC_SERVER_STORE_KEY_FILE to the file that holds it. Without that key the \
                 data cannot be read"
            ));
        }
        (true, Some(key)) if marker.check.as_deref() != Some(key.check_value().as_str()) => {
            return Err(format!(
                "the store key in {key_file} is not the key the data in {data} is encrypted \
                 with: give the file that holds that key"
            ));
        }
        (false, Some(_)) => {
            return Err(format!(
                "the data in {data} was made without a store key, and a key is given in \
                 {key_file}: existing data is not encrypted afterwards. Start without \
                 DIRAC_SERVER_STORE_KEY_FILE, or with an empty data folder (every account then \
                 signs in again)"
            ));
        }
        _ => {}
    }
    if record {
        let text = serde_json::to_string(&marker).expect("plain data serializes");
        crate::auth::write_private(&marker_path, &format!("{text}\n"), !recorded)
            .map_err(|e| format!("could not write {}: {e}", marker_path.display()))?;
    }
    Ok(())
}

/// Whether the backend has kept anything in `data_dir` yet.
fn has_data(data_dir: &Path) -> bool {
    let backend = data_dir.join("backend");
    ["values", "stores"].iter().any(|dir| {
        std::fs::read_dir(backend.join(dir)).is_ok_and(|mut entries| entries.next().is_some())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dirac-server-key-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn data_made_with_a_key_opens_only_with_that_key() {
        let dir = folder("keyed");
        let key = StoreKey::generate().unwrap();
        check(&dir, Some(&key), None).unwrap();
        let marker = std::fs::read_to_string(dir.join(MARKER)).unwrap();
        assert!(!marker.contains(&*key.to_hex()));
        check(&dir, Some(&key), None).unwrap();
        let none = check(&dir, None, None).unwrap_err();
        assert!(
            none.contains("encrypted with a store key, and none is given"),
            "{none}"
        );
        let other = StoreKey::generate().unwrap();
        let wrong = check(&dir, Some(&other), None).unwrap_err();
        assert!(wrong.contains("is not the key"), "{wrong}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn data_made_without_a_key_does_not_open_with_one() {
        let dir = folder("unkeyed");
        check(&dir, None, None).unwrap();
        check(&dir, None, None).unwrap();
        std::fs::create_dir_all(dir.join("backend/stores/slot")).unwrap();
        let key = StoreKey::generate().unwrap();
        let refused = check(&dir, Some(&key), None).unwrap_err();
        assert!(refused.contains("made without a store key"), "{refused}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A folder that was started without a key but holds nothing yet takes
    /// one, and from then on keeps to it.
    #[test]
    fn a_folder_that_holds_nothing_yet_may_take_a_key() {
        let dir = folder("later");
        check(&dir, None, None).unwrap();
        let key = StoreKey::generate().unwrap();
        check(&dir, Some(&key), None).unwrap();
        let none = check(&dir, None, None).unwrap_err();
        assert!(none.contains("none is given"), "{none}");
        check(&dir, Some(&key), None).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Data the server kept before it recorded how is taken as made without
    /// a key; an empty folder takes whatever the first start brings.
    #[test]
    fn data_from_before_the_record_is_taken_as_made_without_a_key() {
        let dir = folder("older");
        std::fs::create_dir_all(dir.join("backend/values")).unwrap();
        std::fs::write(dir.join("backend/values/accounts.json"), "[]").unwrap();
        let key = StoreKey::generate().unwrap();
        let refused = check(&dir, Some(&key), None).unwrap_err();
        assert!(refused.contains("made without a store key"), "{refused}");
        assert!(!dir.join(MARKER).exists());
        check(&dir, None, None).unwrap();
        assert!(dir.join(MARKER).exists());
        std::fs::remove_dir_all(&dir).unwrap();
        let empty = folder("empty");
        std::fs::create_dir_all(empty.join("backend/values")).unwrap();
        check(&empty, Some(&key), None).unwrap();
        check(&empty, Some(&key), None).unwrap();
        std::fs::remove_dir_all(&empty).unwrap();
    }

    #[test]
    fn a_key_file_holds_a_new_key_once() {
        let dir = folder("file");
        let path = dir.join("store-key");
        make(&path).unwrap();
        let key = read(&path).unwrap();
        assert!(make(&path).is_err());
        assert_eq!(read(&path).unwrap().check_value(), key.check_value());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::write(dir.join("not-a-key"), "hello").unwrap();
        assert!(read(&dir.join("not-a-key")).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
