//! The journal of the temporary files saves make beside a place the user
//! picked, so that one a crash or an end of the app left behind is removed
//! at the next start, and nothing else ever is.
//!
//! Each run of the app keeps its notes in a folder of its own, named by a
//! token made up at its start, and holds a lock on `<token>.lock` beside it
//! for as long as it runs. A start removes only what the runs that ended
//! left, so two instances that share the cache never touch each other's
//! saves.
//!
//! A note is written before its temporary file is made, and names the
//! file's folder (as the system resolves it) and the file's name, which
//! carries a random token. Once the file is made, the note gains the file's
//! identity: its device and inode on Unix. At the next start a noted file is
//! removed only when it is a regular file (a link is never followed), of the
//! noted name, in a folder that still resolves to the noted one, and either
//! of the noted identity or, for a note that gained none (a crash between
//! the two writes, or a system without inodes), empty. Anything else is left
//! alone, and the note dropped.

use std::{
    fs::{File, TryLockError},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use serde::{Deserialize, Serialize};

/// What a note says about a temporary file.
#[derive(Serialize, Deserialize)]
struct Note {
    /// The folder, as `canonicalize` gave it when the note was written, in
    /// the platform's encoding, as hex.
    dir: String,
    /// The folder's device and inode (Unix).
    #[serde(default)]
    dir_identity: Option<(u64, u64)>,
    /// The file's name in that folder.
    name: String,
    /// The file's device and inode, once it is made (Unix).
    #[serde(default)]
    identity: Option<(u64, u64)>,
}

/// The journal of this run, in `base`.
pub(crate) struct Journal {
    base: PathBuf,
    run: String,
    /// The lock that says this run is alive, once its folder is made.
    lock: Mutex<Option<File>>,
}

impl Journal {
    pub(crate) fn new(base: PathBuf, run: String) -> Self {
        Self {
            base,
            run,
            lock: Mutex::new(None),
        }
    }

    /// The folder of this run's notes, made (and locked) the first time.
    fn own(&self) -> std::io::Result<PathBuf> {
        let dir = self.base.join(&self.run);
        let mut lock = self.lock.lock().unwrap();
        if lock.is_none() {
            let made = !self.base.exists();
            crate::save::private_dir(&self.base)?;
            if made && let Some(parent) = self.base.parent() {
                crate::save::sync_dir(parent)?;
            }
            let file = take_lock(&self.base.join(format!("{}.lock", self.run)))?;
            crate::save::private_dir(&dir)?;
            crate::save::sync_dir(&self.base)?;
            *lock = Some(file);
        }
        Ok(dir)
    }

    /// This run's own folder, private to the user.
    #[cfg(any(unix, test))]
    pub(crate) fn folder(&self) -> std::io::Result<PathBuf> {
        self.own()
    }

    /// Notes, durably, that the save of `handle` is about to make the file
    /// `name` in `dir`, and answers with the note to [`Self::made`] and
    /// [`Self::done`].
    pub(crate) fn begin(&self, handle: &str, dir: &Path, name: &str) -> std::io::Result<PathBuf> {
        let own = self.own()?;
        let note = own.join(handle);
        let dir = dir.canonicalize()?;
        let content = Note {
            dir: hex(dir.as_os_str().as_encoded_bytes()),
            dir_identity: identity(&std::fs::metadata(&dir)?),
            name: name.to_owned(),
            identity: None,
        };
        write_note(&note, &content)?;
        crate::save::sync_dir(&own)?;
        Ok(note)
    }

    /// Adds the identity of the file the save made to its note.
    pub(crate) fn made(&self, note: &Path, file: &File) -> std::io::Result<()> {
        let Some(identity) = identity(&file.metadata()?) else {
            return Ok(());
        };
        let mut content: Note = serde_json::from_slice(&std::fs::read(note)?)?;
        content.identity = Some(identity);
        // Written beside it and moved over it: a note is whole or as it was.
        let next = note.with_extension("next");
        let _ = std::fs::remove_file(&next);
        write_note(&next, &content)?;
        std::fs::rename(&next, note)?;
        crate::save::sync_dir(note.parent().unwrap_or(Path::new(".")))
    }

    /// Drops the note of a save whose file is in place or gone.
    pub(crate) fn done(&self, note: &Path) {
        let _ = std::fs::remove_file(note);
    }

    /// Removes what the runs that ended left, and their notes. Runs that are
    /// still going (another instance) are left alone.
    pub(crate) fn clean(&self) {
        let Ok(entries) = std::fs::read_dir(&self.base) else {
            return;
        };
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == self.run || name.starts_with(&format!("{}.", self.run)) {
                continue;
            }
            if !kind.is_dir() {
                match name.strip_suffix(".lock") {
                    // A lock is removed with its run's folder, if it has
                    // one. One without a folder goes once no run holds it:
                    // a run that loses its lock before making its folder
                    // makes the lock again (see `take_lock`).
                    Some(run) => {
                        let folder = std::fs::symlink_metadata(self.base.join(run));
                        if matches!(&folder, Err(e) if e.kind() == std::io::ErrorKind::NotFound)
                            && let Ok(Some(lock)) = open_regular(&path)
                            && lock.try_lock().is_ok()
                        {
                            let _ = std::fs::remove_file(&path);
                        }
                    }
                    None => {
                        let _ = std::fs::remove_file(&path);
                    }
                }
                continue;
            }
            let lock_path = self.base.join(format!("{name}.lock"));
            let lock = match open_regular(&lock_path) {
                Ok(Some(lock)) => Some(lock),
                // Not a file this app made: neither waited on nor touched.
                Ok(None) => continue,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => continue,
            };
            if let Some(lock) = &lock
                && lock.try_lock().is_err()
            {
                // Another instance, still running.
                continue;
            }
            remove_noted(&path);
            let _ = std::fs::remove_dir_all(&path);
            let _ = std::fs::remove_file(&lock_path);
        }
    }
}

/// Makes and locks the lock file of a run. Another instance's start can take
/// it for an ended run's, hold it for a moment and remove it; the lock is
/// then waited for, or made again, so a run never goes on without the lock
/// that its folder's name stands for.
fn take_lock(path: &Path) -> std::io::Result<File> {
    for _ in 0..50 {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path)?;
        match file.try_lock() {
            Ok(()) if still_named(path, &file) => return Ok(file),
            Ok(()) | Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(e)) => return Err(e),
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Err(std::io::Error::other(
        "the lock of this run could not be taken",
    ))
}

/// Whether `path` still names `file`: the file it names has the same
/// identity, or (without identities) there is one. Only the run itself ever
/// makes a file of its lock's name.
fn still_named(path: &Path, file: &File) -> bool {
    match (std::fs::symlink_metadata(path), file.metadata()) {
        (Ok(named), Ok(held)) => named.is_file() && identity(&named) == identity(&held),
        _ => false,
    }
}

/// The most a note can hold; one larger is not one this app wrote.
const NOTE_LIMIT: u64 = 64 * 1024;

/// A note's content, when it is a regular file.
fn read_note(path: &Path) -> Option<Vec<u8>> {
    let file = open_regular(path).ok()??;
    let mut bytes = Vec::new();
    file.take(NOTE_LIMIT).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// Opens `path` to read when it is a regular file, and answers `None` for
/// anything else. A link is not followed, and a FIFO someone put there is
/// opened without waiting for a writer, so a start never hangs on one.
fn open_regular(path: &Path) -> std::io::Result<Option<File>> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    #[cfg(not(unix))]
    if !std::fs::symlink_metadata(path)?.is_file() {
        return Ok(None);
    }
    let file = options.open(path)?;
    Ok(file.metadata()?.is_file().then_some(file))
}

/// Removes what the notes in `run` name, where each may be removed.
fn remove_noted(run: &Path) {
    let Ok(notes) = std::fs::read_dir(run) else {
        return;
    };
    for note in notes.filter_map(Result::ok) {
        let Some(bytes) = read_note(&note.path()) else {
            continue;
        };
        let Ok(content) = serde_json::from_slice::<Note>(&bytes) else {
            continue;
        };
        let handle = note.file_name().to_string_lossy().into_owned();
        if content.name != crate::save::temporary_name(&handle) {
            continue;
        }
        let Some(dir) = unhex(&content.dir) else {
            continue;
        };
        // SAFETY: written from an `OsStr`'s encoded bytes by `begin`, on
        // this platform.
        let dir = PathBuf::from(unsafe { std::ffi::OsString::from_encoded_bytes_unchecked(dir) });
        // The folder still resolves to the noted one: no link in its path
        // now leads elsewhere.
        if dir.canonicalize().ok().as_ref() != Some(&dir) {
            continue;
        }
        match remove_if_ours(&dir, &content) {
            Ok(true) => {
                tracing::info!(path = %dir.join(&content.name).display(), "removed what an unfinished save left");
            }
            Ok(false) => {}
            Err(e) => tracing::warn!("leaving what an unfinished save left: {e}"),
        }
    }
}

#[cfg(not(unix))]
/// Whether a noted file is the one its save made: a regular file, of the
/// noted identity, or empty when none was noted.
fn ours(found: &std::fs::Metadata, note: &Note) -> bool {
    found.file_type().is_file()
        && match note.identity {
            Some(noted) => identity(found) == Some(noted),
            None => found.len() == 0,
        }
}

/// Removes the noted file when it is the one its save made, looking it up
/// and removing it through a handle on its folder, which is opened without
/// following a link and must be the noted folder: nothing found through a
/// link is ever looked at or removed.
#[cfg(unix)]
fn remove_if_ours(dir: &Path, note: &Note) -> std::io::Result<bool> {
    use std::os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::ffi::OsStrExt,
    };
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes())?;
    let name = std::ffi::CString::new(note.name.as_bytes())?;
    // SAFETY: a valid, terminated path; the descriptor is owned below.
    let fd = unsafe {
        libc::open(
            path.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: just opened, and owned by nothing else.
    let folder = unsafe { OwnedFd::from_raw_fd(fd) };
    let folder = File::from(folder);
    if note.dir_identity.is_none() || identity(&folder.metadata()?) != note.dir_identity {
        return Ok(false);
    }
    let mut found = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: a valid descriptor and name, and room for the answer.
    if unsafe {
        libc::fstatat(
            folder.as_raw_fd(),
            name.as_ptr(),
            found.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        let e = std::io::Error::last_os_error();
        return if e.kind() == std::io::ErrorKind::NotFound {
            Ok(false)
        } else {
            Err(e)
        };
    }
    // SAFETY: filled by a successful `fstatat`.
    let found = unsafe { found.assume_init() };
    // On 32-bit Android, stat's mode is wider than libc's file-type constants.
    #[allow(clippy::unnecessary_cast)]
    let regular = (found.st_mode as u32 & libc::S_IFMT as u32) == libc::S_IFREG as u32;
    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    let found_identity = (found.st_dev as u64, found.st_ino as u64);
    let is_ours = regular
        && match note.identity {
            Some(noted) => found_identity == noted,
            None => found.st_size == 0,
        };
    if !is_ours {
        return Ok(false);
    }
    // SAFETY: a valid descriptor and name.
    if unsafe { libc::unlinkat(folder.as_raw_fd(), name.as_ptr(), 0) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(true)
}

/// Removes the noted file when it is the one its save made. Without a
/// file's identity here (Windows), only an empty file of the noted name
/// goes: one a crash left with content in it stays.
#[cfg(not(unix))]
fn remove_if_ours(dir: &Path, note: &Note) -> std::io::Result<bool> {
    let path = dir.join(&note.name);
    let found = match std::fs::symlink_metadata(&path) {
        Ok(found) => found,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    if !ours(&found, note) {
        return Ok(false);
    }
    std::fs::remove_file(&path)?;
    Ok(true)
}

/// A file's device and inode, where the platform has them.
fn identity(metadata: &std::fs::Metadata) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((metadata.dev(), metadata.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        None
    }
}

fn write_note(path: &Path, note: &Note) -> std::io::Result<()> {
    let mut file = crate::save::private_file(path)?;
    file.write_all(&serde_json::to_vec(note)?)?;
    file.sync_all()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dirac-unfinished-{}",
            dirac_core::util::random_id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A save that began in `journal`, made its file in `picked` and wrote
    /// `content`, and whose run then ended.
    fn crashed(journal: &Journal, picked: &Path, content: &[u8], with_identity: bool) -> PathBuf {
        let handle = crate::save::new_handle();
        let name = crate::save::temporary_name(&handle);
        let note = journal.begin(&handle, picked, &name).unwrap();
        let path = picked.join(&name);
        let mut file = crate::save::private_file(&path).unwrap();
        file.write_all(content).unwrap();
        if with_identity {
            journal.made(&note, &file).unwrap();
        }
        path
    }

    /// Ends the journal's run. The lock is let go by name: a process another
    /// test is starting just now holds a copy of it for a moment, which
    /// closing this one would leave locked.
    fn ended(journal: Journal) {
        if let Some(lock) = journal.lock.lock().unwrap().take() {
            lock.unlock().unwrap();
        }
    }

    #[test]
    fn a_file_the_ended_run_made_goes_and_nothing_else() {
        let root = dir();
        let picked = root.join("picked");
        std::fs::create_dir_all(&picked).unwrap();
        let base = root.join("unfinished-saves");
        let old = Journal::new(base.clone(), "old".to_owned());
        let made = crashed(&old, &picked, b"half", true);
        // A note without the file's identity: only an empty file goes.
        let empty = crashed(&old, &picked, b"", false);
        let full = crashed(&old, &picked, b"someone's", false);
        ended(old);
        Journal::new(base.clone(), "new".to_owned()).clean();
        // Without a file's identity (Windows), a file with content stays.
        #[cfg(unix)]
        assert!(!made.exists());
        #[cfg(not(unix))]
        assert!(made.exists());
        assert!(!empty.exists());
        assert_eq!(std::fs::read(&full).unwrap(), b"someone's");
        assert!(!base.join("old").exists());
        assert!(!base.join("old.lock").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_file_that_took_the_noted_place_later_stays() {
        let root = dir();
        let picked = root.join("picked");
        std::fs::create_dir_all(&picked).unwrap();
        let base = root.join("unfinished-saves");
        let old = Journal::new(base.clone(), "old".to_owned());
        let made = crashed(&old, &picked, b"half", true);
        // Another file took its place under its name. It is made beside it
        // and moved over it: made after the save's file was deleted, it could
        // get that file's inode back (ext4 gives a freed inode out again at
        // once), and a file of the noted name and identity is taken for the
        // save's. That needs another program to make a file of the save's
        // random name just then, a window recorded in the port status.
        let other = picked.join("other");
        std::fs::write(&other, b"not the save's").unwrap();
        std::fs::rename(&other, &made).unwrap();
        ended(old);
        Journal::new(base, "new".to_owned()).clean();
        assert_eq!(std::fs::read(&made).unwrap(), b"not the save's");
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn links_are_never_followed() {
        let root = dir();
        let picked = root.join("picked");
        let elsewhere = root.join("elsewhere");
        std::fs::create_dir_all(&picked).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        let base = root.join("unfinished-saves");
        let old = Journal::new(base.clone(), "old".to_owned());
        // A link at the noted name: neither it nor what it leads to goes.
        let at_link = crashed(&old, &picked, b"", false);
        std::fs::remove_file(&at_link).unwrap();
        let target = elsewhere.join("precious");
        std::fs::write(&target, b"").unwrap();
        std::os::unix::fs::symlink(&target, &at_link).unwrap();
        ended(old);
        Journal::new(base.clone(), "new".to_owned()).clean();
        assert!(
            std::fs::symlink_metadata(&at_link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert!(target.exists());

        // The noted folder became a link to another folder that holds a
        // file of the noted name: it stays.
        let old = Journal::new(base.clone(), "older".to_owned());
        let moved = root.join("moved");
        std::fs::create_dir_all(&moved).unwrap();
        let made = crashed(&old, &moved, b"", false);
        let name = made.file_name().unwrap().to_owned();
        std::fs::remove_dir_all(&moved).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &moved).unwrap();
        std::fs::write(elsewhere.join(&name), b"").unwrap();
        ended(old);
        Journal::new(base, "newer".to_owned()).clean();
        assert!(elsewhere.join(&name).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn the_saves_of_a_run_still_going_are_left_alone() {
        let root = dir();
        let picked = root.join("picked");
        std::fs::create_dir_all(&picked).unwrap();
        let base = root.join("unfinished-saves");
        let running = Journal::new(base.clone(), "running".to_owned());
        let made = crashed(&running, &picked, b"half", true);
        // Another instance starts while this one runs.
        Journal::new(base.clone(), "other".to_owned()).clean();
        assert!(made.exists());
        assert!(base.join("running").exists());
        ended(running);
        Journal::new(base, "later".to_owned()).clean();
        #[cfg(unix)]
        assert!(!made.exists());
        #[cfg(not(unix))]
        assert!(made.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_lock_without_a_folder_goes_once_no_run_holds_it() {
        let root = dir();
        let base = root.join("unfinished-saves");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("gone.lock"), b"").unwrap();
        // A run between making its lock and its folder.
        let starting = File::create(base.join("starting.lock")).unwrap();
        starting.try_lock().unwrap();
        Journal::new(base.clone(), "new".to_owned()).clean();
        assert!(!base.join("gone.lock").exists());
        assert!(base.join("starting.lock").exists());
        drop(starting);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_run_whose_lock_another_start_removed_makes_it_again() {
        let root = dir();
        let base = root.join("unfinished-saves");
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("run.lock");
        // Another start holds the new lock, takes it for an ended run's and
        // removes it.
        let other = File::create(&path).unwrap();
        other.try_lock().unwrap();
        let remover = std::thread::spawn({
            let path = path.clone();
            move || {
                std::thread::sleep(Duration::from_millis(100));
                std::fs::remove_file(&path).unwrap();
                drop(other);
            }
        });
        let journal = Journal::new(base.clone(), "run".to_owned());
        journal.folder().unwrap();
        remover.join().unwrap();
        // The run holds a lock at the lock's name.
        let held = File::open(&path).unwrap();
        assert!(held.try_lock().is_err());
        drop(journal);
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn a_fifo_in_the_journal_is_never_waited_on() {
        fn fifo(path: &Path) {
            use std::os::unix::ffi::OsStrExt;
            let path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
            // SAFETY: a valid, terminated path.
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        }
        let root = dir();
        let base = root.join("unfinished-saves");
        // A FIFO as an ended run's note, and as another run's lock.
        std::fs::create_dir_all(base.join("old")).unwrap();
        fifo(&base.join("old").join(crate::save::new_handle()));
        std::fs::create_dir_all(base.join("odd")).unwrap();
        fifo(&base.join("odd.lock"));
        let (done, finished) = std::sync::mpsc::channel();
        let cleaning = base.clone();
        std::thread::spawn(move || {
            Journal::new(cleaning, "new".to_owned()).clean();
            let _ = done.send(());
        });
        finished
            .recv_timeout(Duration::from_secs(10))
            .expect("the start waited on a FIFO");
        assert!(!base.join("old").exists());
        let _ = std::fs::remove_dir_all(root);
    }
}
