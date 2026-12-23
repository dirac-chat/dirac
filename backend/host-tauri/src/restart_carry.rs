//! What the page keeps across a restart of the app (its drafts and open
//! views), in a file between the two starts: encrypted with the data's key
//! where the app keeps one (`store_key`), as everything else the page keeps
//! there is, and readable to the user alone.

use std::{io, path::Path};

use dirac_core::store_key::{StoreKey, is_sealed};

/// What the value is sealed as.
const NAME: &str = "restart_carry";

/// Keeps `carry` in `file` for the next start.
pub(crate) fn keep(file: &Path, carry: &str, key: Option<&StoreKey>) -> io::Result<()> {
    let value = match key {
        Some(key) => key.seal(NAME, carry.as_bytes()).map_err(io::Error::other)?,
        None => carry.as_bytes().to_vec(),
    };
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // A new file, which has the permissions given here from the start.
    match std::fs::remove_file(file) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    io::Write::write_all(&mut options.open(file)?, &value)
}

/// What the last start kept in `file`, once.
pub(crate) fn take(file: &Path, key: Option<&StoreKey>) -> Option<String> {
    let value = std::fs::read(file);
    let _ = std::fs::remove_file(file);
    let value = value.ok()?;
    let carry = if is_sealed(&value) {
        key?.open(NAME, &value).ok()?.to_vec()
    } else {
        value
    };
    String::from_utf8(carry).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CARRY: &str = r#"{"at":1,"drafts":[{"key":"garden","text":"Half a sentence"}]}"#;

    fn file(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("dirac-carry-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("restart-carry.json")
    }

    #[test]
    fn a_carry_is_kept_as_the_data_is_and_taken_once() {
        let key = StoreKey::generate().unwrap();
        for (name, key) in [("sealed", Some(&key)), ("plain", None)] {
            let file = file(name);
            keep(&file, "an earlier one", key).unwrap();
            keep(&file, CARRY, key).unwrap();
            let kept = std::fs::read(&file).unwrap();
            assert_eq!(is_sealed(&kept), key.is_some());
            assert_eq!(
                String::from_utf8_lossy(&kept).contains("Half a sentence"),
                key.is_none()
            );
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&file).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o600);
            }
            assert_eq!(take(&file, key).as_deref(), Some(CARRY));
            assert!(!file.exists());
            assert_eq!(take(&file, key), None);
        }
    }

    #[test]
    fn a_carry_that_does_not_open_is_dropped() {
        let file = file("dropped");
        let key = StoreKey::generate().unwrap();
        for other in [None, Some(StoreKey::generate().unwrap())] {
            keep(&file, CARRY, Some(&key)).unwrap();
            assert_eq!(take(&file, other.as_ref()), None);
            assert!(!file.exists());
        }
        // One an earlier version kept is still taken.
        std::fs::write(&file, CARRY).unwrap();
        assert_eq!(take(&file, Some(&key)).as_deref(), Some(CARRY));
    }
}
