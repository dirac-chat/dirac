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

pub use dirac_core::store_conversion::MARKER;
use dirac_core::{
    store_conversion::{Marker, write_marker},
    store_key::StoreKey,
};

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
/// `key_file` only names the file in what is said. Answers whether the data
/// was kept under the first scheme (`Marker::from_scheme_0`): the host opens
/// it so, and `upgrade` brings it to this one.
pub fn check(
    data_dir: &Path,
    key: Option<&StoreKey>,
    key_file: Option<&Path>,
) -> Result<bool, String> {
    let marker_path = data_dir.join(MARKER);
    let marker = match std::fs::read_to_string(&marker_path) {
        Ok(text) => match serde_json::from_str::<Marker>(&text) {
            Ok(marker) => Some(marker),
            // A first start that was cut off, by a full disk or a crash,
            // may have left a part of it: nothing was kept under it.
            Err(_) if !has_data(data_dir) => None,
            Err(e) => return Err(format!("could not read {}: {e}", marker_path.display())),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("could not read {}: {e}", marker_path.display())),
    };
    let key_file = key_file.map_or_else(|| "the key file".to_owned(), |f| f.display().to_string());
    let data = data_dir.display();
    let fresh = key.map_or_else(Marker::plain, |key| Marker::keyed(key, false));
    let (marker, record) = match marker {
        // A folder that holds nothing yet may start being encrypted.
        Some(Marker { keyed: false, .. }) if key.is_some() && !has_data(data_dir) => {
            tracing::info!("the data folder holds nothing yet: its data will be encrypted");
            (fresh, true)
        }
        // Recorded under an earlier scheme with nothing kept yet, with the
        // same key: recorded anew.
        Some(marker)
            if marker.check_scheme().is_err()
                && !has_data(data_dir)
                && key.is_some_and(|key| marker.is_key(key)) =>
        {
            (fresh, true)
        }
        // Data kept under the first scheme is brought to this one once the
        // folder is locked (`upgrade`); any other is not this version's.
        Some(marker) => {
            if marker.scheme != 0
                && let Err(why) = marker.check_scheme()
            {
                return Err(format!(
                    "{why}. Start this server with an empty data folder (every account then \
                     signs in again), or run the version that encrypted it"
                ));
            }
            (marker, false)
        }
        // Data from before the server recorded this was made without a key.
        None if has_data(data_dir) => (Marker::plain(), true),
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
        write_marker(data_dir, &marker)?;
    }
    Ok(marker.keyed && (marker.scheme == 0 || marker.from_scheme_0))
}

/// Brings data `check` found kept under the first scheme to this one, in
/// place and crash-safe (`store_conversion::upgrade_folder`), with the data
/// folder `root` locked; nothing to do otherwise. A failure changes nothing
/// that a later start cannot finish, and says so.
pub fn upgrade(data_dir: &Path, root: &Path, key: &StoreKey) -> Result<(), String> {
    let started = std::time::Instant::now();
    match dirac_core::store_conversion::upgrade_folder(data_dir, root, key) {
        Ok(converted) => {
            if converted.databases + converted.values > 0 {
                tracing::info!(
                    databases = converted.databases,
                    ms = started.elapsed().as_millis() as u64,
                    "the data kept under the earlier encryption is upgraded"
                );
            }
            for other in &converted.other {
                tracing::warn!(file = %other, "a file in the data folder is not encrypted");
            }
            Ok(())
        }
        Err(why) => Err(format!(
            "could not bring the data in {} to this version's encryption: {why}. Nothing was \
             lost, and the next start tries again",
            data_dir.display()
        )),
    }
}

/// Whether the backend has kept anything in `data_dir` yet.
fn has_data(data_dir: &Path) -> bool {
    dirac_core::store_conversion::has_data(&data_dir.join("backend"))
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

    /// The first start was cut off as it wrote the record: the next one takes
    /// what it brings, as an empty folder does. With data beside it, how
    /// that was made is not guessed. What cannot be written leaves nothing.
    #[test]
    fn a_first_start_that_was_cut_off_starts_the_next_time() {
        let dir = folder("cut-off");
        let key = StoreKey::generate().unwrap();
        for left in ["", "\n", "{\"keyed\":fal"] {
            for key in [None, Some(&key)] {
                std::fs::write(dir.join(MARKER), left).unwrap();
                check(&dir, key, None).unwrap();
                let recorded = dirac_core::store_conversion::read_marker(&dir).unwrap();
                assert_eq!(recorded.unwrap().keyed, key.is_some());
            }
        }
        std::fs::create_dir_all(dir.join("backend/stores/slot")).unwrap();
        std::fs::write(dir.join(MARKER), "").unwrap();
        let why = check(&dir, None, None).unwrap_err();
        assert!(why.contains("could not read"), "{why}");
        std::fs::remove_dir_all(&dir).unwrap();
        // Something is in the way of the copy it is written to first.
        let full = folder("full");
        std::fs::create_dir_all(full.join(format!("{MARKER}.tmp"))).unwrap();
        assert!(check(&full, None, None).is_err());
        assert!(!full.join(MARKER).exists());
        std::fs::remove_dir_all(&full).unwrap();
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

    /// A folder keyed before there were schemes: recorded anew while it
    /// holds nothing, opened as kept so, to be upgraded, once it holds data;
    /// never with another key. A scheme this version does not know is
    /// refused with that said.
    #[test]
    fn data_keyed_under_an_earlier_scheme() {
        let dir = folder("scheme");
        let key = StoreKey::generate().unwrap();
        let old = Marker {
            scheme: 0,
            ..Marker::keyed(&key, false)
        };
        let write = |marker: &Marker| {
            std::fs::write(dir.join(MARKER), serde_json::to_string(marker).unwrap()).unwrap()
        };
        write(&old);
        check(&dir, Some(&key), None).unwrap();
        let recorded: Marker =
            serde_json::from_str(&std::fs::read_to_string(dir.join(MARKER)).unwrap()).unwrap();
        assert_eq!(recorded, Marker::keyed(&key, false));
        write(&old);
        let values = dir.join("backend").join("values");
        std::fs::create_dir_all(&values).unwrap();
        std::fs::write(values.join("accounts.json"), "sealed").unwrap();
        assert!(
            check(&dir, Some(&key), None).unwrap(),
            "kept under scheme 0"
        );
        assert_eq!(
            serde_json::from_str::<Marker>(&std::fs::read_to_string(dir.join(MARKER)).unwrap())
                .unwrap(),
            old,
            "as it was until the upgrade"
        );
        let other = StoreKey::generate().unwrap();
        assert!(
            check(&dir, Some(&other), None)
                .unwrap_err()
                .contains("is not the key")
        );
        assert!(
            check(&dir, None, None)
                .unwrap_err()
                .contains("none is given")
        );
        write(&Marker {
            scheme: 2,
            ..Marker::keyed(&key, false)
        });
        let why = check(&dir, Some(&key), None).unwrap_err();
        assert!(why.contains("another version of Dirac"), "{why}");
        std::fs::remove_dir_all(&dir).unwrap();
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
