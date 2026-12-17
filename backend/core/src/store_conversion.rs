//! A data folder kept in the clear, encrypted in place with a store key
//! (`Host::store_key`): what the desktop app's earlier versions wrote,
//! taken over by one that keeps its key in the system's secret store.
//!
//! Every SQLite file under the folder (the SDK's stores, the search index,
//! the stores of replaced logins) becomes an SQLCipher file under its own
//! key, and every saved value is sealed, as `DirHost` seals what it saves.
//!
//! The folder records what it holds in a marker (`MARKER`), which never
//! holds the key, only a value that tells one key from another. Before the
//! first file changes, the marker says the folder is being converted; only
//! once every file is, it says the folder is encrypted. Every file gets an
//! encrypted copy beside it first (a database's made by SQLCipher, a
//! value's sealed), and only then does each copy, atomically, take its
//! file's place: a conversion that fails before that has changed nothing,
//! and the folder goes on in the clear (`undo_if_untouched`). A conversion
//! cut short anywhere, the process killed or the machine off, leaves every
//! file either as it was or encrypted, which the file itself tells, and the
//! next start finishes what is left. Nothing is ever deleted that is not a
//! copy.

use std::{
    fs,
    io::{Read as _, Write as _},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use crate::store_key::{StoreKey, is_sealed};

/// The file in a data folder that records how its data is kept.
pub const MARKER: &str = "store-key.json";

/// What every SQLite file that is not encrypted starts with.
const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";

/// What a file being encrypted is called beside the file, until it takes
/// its place.
const ENCRYPTING: &str = ".encrypting";

/// The folders of a data folder that hold what the backend saves.
const VALUES: &str = "values";

/// How data is encrypted with a store key now: SQLite files whole with
/// SQLCipher, values sealed under their names on disk (`value_name`). Data
/// keyed in another way is refused with that said, rather than met with
/// files that do not open; but for what the server kept before there were
/// schemes (scheme 0: values sealed under their keys, the SDK's stores
/// encrypting the values inside them), which it brings to this one
/// (`upgrade_folder`, `Marker::from_scheme_0`).
pub const SCHEME: u32 = 1;

/// How the data in a folder is kept.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Marker {
    /// Whether the data is encrypted with a store key, or being encrypted.
    pub keyed: bool,
    /// How it is encrypted (`SCHEME`), when it is. A keyed marker without
    /// one was written before there were schemes.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub scheme: u32,
    /// The key's check value (`StoreKey::check_value`), when it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<String>,
    /// Whether some of the data may still be in the clear: a conversion
    /// started and has not finished.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub converting: bool,
    /// Whether the data was kept under scheme 0 before (`upgrade_folder`):
    /// the SDK's stores also encrypt the values inside them with the store
    /// key, and values saved then are sealed under their keys, not their
    /// names on disk. Both still open so (`Host::stores_seal_values`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub from_scheme_0: bool,
}

impl Marker {
    /// Data kept with `key`, all of it encrypted, or not yet all.
    pub fn keyed(key: &StoreKey, converting: bool) -> Self {
        Self {
            keyed: true,
            scheme: SCHEME,
            check: Some(key.check_value()),
            converting,
            from_scheme_0: false,
        }
    }

    /// Data kept in the clear.
    pub fn plain() -> Self {
        Self::default()
    }

    /// Whether `key` is the key this data is kept with.
    pub fn is_key(&self, key: &StoreKey) -> bool {
        self.keyed && self.check.as_deref() == Some(key.check_value().as_str())
    }

    /// Refuses keyed data that this version does not know how to read.
    pub fn check_scheme(&self) -> Result<(), String> {
        if !self.keyed || self.scheme == SCHEME {
            return Ok(());
        }
        Err(format!(
            "the data in this folder was encrypted by another version of Dirac (scheme {}), \
             which this version cannot read (scheme {SCHEME})",
            self.scheme
        ))
    }
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// The marker in `dir`, if there is one.
pub fn read_marker(dir: &Path) -> Result<Option<Marker>, String> {
    let path = dir.join(MARKER);
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|e| format!("could not read {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("could not read {}: {e}", path.display())),
    }
}

/// Writes the marker in `dir`, atomically: what was there before or this,
/// never a part of either.
pub fn write_marker(dir: &Path, marker: &Marker) -> Result<(), String> {
    let text = serde_json::to_string(marker).expect("plain data serializes");
    replace_file(&dir.join(MARKER), format!("{text}\n").as_bytes())
        .map_err(|e| format!("could not write {}: {e}", dir.join(MARKER).display()))
}

/// The folders of a data folder that hold its data: the saved values, the
/// SDK's stores with the search indexes, and the page's storage. Nothing
/// else in it is converted, its lock file above all (`lock_root`), which the
/// converting process holds and which Windows does not let even that
/// process read through another handle.
const DATA_DIRS: [&str; 3] = [VALUES, "stores", crate::page_storage::DIR];

/// Whether the backend has kept anything in its data folder `root` yet.
pub fn has_data(root: &Path) -> bool {
    DATA_DIRS
        .iter()
        .any(|dir| fs::read_dir(root.join(dir)).is_ok_and(|mut entries| entries.next().is_some()))
}

/// The name a value saved under `key` has on disk, and is sealed under.
pub fn value_name(key: &str) -> String {
    key.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

/// A point of a conversion, where a test may stop it as a crash would.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// The marker says the folder is being converted; nothing changed yet.
    Started,
    /// A database's encrypted copy is written beside it, not yet in place.
    CopyWritten,
    /// A database's encrypted copy has taken its place.
    DatabaseDone,
    /// A value's sealed copy is written beside it, not yet in place.
    ValueWritten,
    /// A value's sealed copy has taken its place.
    ValueDone,
    /// Every file is encrypted; the marker does not say so yet.
    FilesDone,
}

/// What a conversion did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Converted {
    /// Databases encrypted now.
    pub databases: usize,
    /// Values sealed now.
    pub values: usize,
    /// Files left as they are, neither a database nor a value: the paths
    /// under the folder, for a log line (no content).
    pub other: Vec<String>,
}

/// Encrypts everything in the clear in the data folder `root` with `key`,
/// and records in its marker that it is kept with the key. The caller holds
/// the folder's lock (`lock_root`): nothing else has a file open there.
/// Takes up where an earlier conversion stopped. Fails without changing
/// anything when the marker says the data is kept with another key, or
/// under another scheme.
pub fn encrypt_folder(root: &Path, key: &StoreKey) -> Result<Converted, String> {
    encrypt_folder_with(root, key, &mut |_| Ok(()))
}

/// `encrypt_folder`, which calls `at` at each point a test may stop it: an
/// error there ends the conversion as a crash would, leaving every file as
/// it is.
pub fn encrypt_folder_with(
    root: &Path,
    key: &StoreKey,
    at: &mut dyn FnMut(Step) -> Result<(), String>,
) -> Result<Converted, String> {
    convert_folder(root, root, key, false, at)
}

/// Brings the server's data folder `root`, whose marker is in `marker_dir`,
/// from the first scheme the server kept it under (`Marker::from_scheme_0`)
/// to this one, with the same key: its SDK stores become SQLCipher files,
/// as a folder in the clear's do, keeping their values encrypted inside as
/// they were, and its values stay sealed as they are. Crash-safe as
/// `encrypt_folder`, which this is with the marker apart; a conversion cut
/// short is finished by the next call. Nothing to do for data kept under
/// this scheme already.
pub fn upgrade_folder(marker_dir: &Path, root: &Path, key: &StoreKey) -> Result<Converted, String> {
    upgrade_folder_with(marker_dir, root, key, &mut |_| Ok(()))
}

/// `upgrade_folder`, stopped as `encrypt_folder_with` is.
pub fn upgrade_folder_with(
    marker_dir: &Path,
    root: &Path,
    key: &StoreKey,
    at: &mut dyn FnMut(Step) -> Result<(), String>,
) -> Result<Converted, String> {
    match read_marker(marker_dir)? {
        Some(marker) if marker.keyed && (marker.scheme == 0 || marker.converting) => {
            convert_folder(marker_dir, root, key, true, at)
        }
        _ => Ok(Converted::default()),
    }
}

/// Converts what is left in the clear in `root`, recording it in the marker
/// in `marker_dir`; `upgrade` takes data kept under scheme 0 too.
fn convert_folder(
    marker_dir: &Path,
    root: &Path,
    key: &StoreKey,
    upgrade: bool,
    at: &mut dyn FnMut(Step) -> Result<(), String>,
) -> Result<Converted, String> {
    let from_scheme_0 = match read_marker(marker_dir)? {
        Some(marker) if marker.keyed && marker.scheme == 0 && upgrade => {
            if !marker.is_key(key) {
                return Err("the data in this folder is encrypted with another key".to_owned());
            }
            true
        }
        Some(marker) => {
            marker.check_scheme()?;
            if marker.keyed && !marker.is_key(key) {
                return Err("the data in this folder is encrypted with another key".to_owned());
            }
            marker.from_scheme_0
        }
        None => false,
    };
    // A database the last conversion could not encrypt is tried alone
    // first: one that still cannot be does not make every start copy all
    // the others again.
    retry_refused(root, key)?;
    let plan = plan(root)?;
    check_space(root, plan.bytes)?;
    let marker = |converting| Marker {
        from_scheme_0,
        ..Marker::keyed(key, converting)
    };
    write_marker(marker_dir, &marker(true))?;
    at(Step::Started)?;
    let mut converted = Converted {
        other: plan.other,
        ..Converted::default()
    };
    // Every encrypted copy is made before any takes its file's place: what
    // fails meanwhile (a database the export refuses, a full disk) leaves
    // every file in the clear, and the folder can go on so
    // (`undo_if_untouched`).
    let mut copies = Vec::new();
    for (path, work) in &plan.work {
        match work {
            Work::Seal => {
                if let Some(copy) = seal_copy(path, key, at)? {
                    copies.push((copy, path, false));
                }
            }
            Work::Encrypt => match encrypt_copy(path, &database_key(path, key), at) {
                Ok(copy) => copies.push((copy, path, true)),
                Err(why) => {
                    record_refused(root, path);
                    return Err(why);
                }
            },
        }
    }
    for (copy, path, database) in copies {
        put_in_place(&copy, path, database, at)?;
        if database {
            converted.databases += 1;
        } else {
            converted.values += 1;
        }
    }
    // What an earlier conversion left half made, and side files of
    // databases no longer there, go now that everything is in place.
    for path in &plan.left_over {
        remove_if_there(path)?;
    }
    at(Step::FilesDone)?;
    write_marker(marker_dir, &marker(false))?;
    Ok(converted)
}

/// What a conversion does to a file.
enum Work {
    /// A value in the clear, sealed.
    Seal,
    /// A database in the clear, encrypted.
    Encrypt,
}

/// What a conversion of a folder has to do, found before it does any.
struct Plan {
    work: Vec<(PathBuf, Work)>,
    /// What it needs free beside the data: room for an encrypted copy of
    /// every file it converts, which all exist beside them before any takes
    /// its place. Files already encrypted (a conversion resumed) need none.
    bytes: u64,
    /// Copies an earlier conversion left.
    left_over: Vec<PathBuf>,
    /// Files neither a database nor a value, left as they are.
    other: Vec<String>,
}

fn plan(root: &Path) -> Result<Plan, String> {
    let mut files = Vec::new();
    for dir in DATA_DIRS {
        let dir = root.join(dir);
        if dir.is_dir() {
            walk(&dir, &mut files).map_err(|e| format!("could not list {}: {e}", dir.display()))?;
        }
    }
    let mut plan = Plan {
        work: Vec::new(),
        bytes: 0,
        left_over: Vec::new(),
        other: Vec::new(),
    };
    let size = |path: &Path| fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    for path in files {
        let relative = path.strip_prefix(root).unwrap_or(&path).to_owned();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.ends_with(ENCRYPTING) {
            plan.left_over.push(path);
            continue;
        }
        if name.starts_with(MARKER) || is_sqlite_side_file(name) {
            continue;
        }
        if relative.starts_with(VALUES) {
            let bytes =
                fs::read(&path).map_err(|e| format!("could not read {}: {e}", path.display()))?;
            if !is_sealed(&bytes) {
                plan.bytes += bytes.len() as u64;
                plan.work.push((path, Work::Seal));
            }
            continue;
        }
        match sqlite_state(&path)? {
            FileState::Plain => {
                // A database's log is counted with it: the copy takes it in.
                plan.bytes += sqlite_files(&path)
                    .iter()
                    .take(2)
                    .map(|f| size(f))
                    .sum::<u64>();
                plan.work.push((path, Work::Encrypt));
            }
            FileState::Encrypted | FileState::Empty => {}
            FileState::Other => plan.other.push(relative.display().to_string()),
        }
    }
    Ok(plan)
}

/// The key of the database at `path`: the search index has a key of its
/// own; every other database is one of the SDK's stores.
fn database_key(path: &Path, key: &StoreKey) -> zeroize::Zeroizing<[u8; 32]> {
    if path.file_name().and_then(|n| n.to_str()) == Some(crate::account::search::FILE) {
        key.search_index()
    } else {
        key.sdk_stores()
    }
}

/// Names, in the data folder, the database a conversion could not encrypt.
const REFUSED: &str = "store-key-refused";

/// Notes that the database at `path` could not be encrypted, for the next
/// conversion to try it alone first (`retry_refused`).
fn record_refused(root: &Path, path: &Path) {
    let relative = path.strip_prefix(root).unwrap_or(path);
    if let Err(error) = replace_file(&root.join(REFUSED), relative.to_string_lossy().as_bytes()) {
        tracing::warn!(%error, "could not note which database could not be encrypted");
    }
}

/// Tries alone the database the last conversion could not encrypt, if any:
/// fails, changing nothing, while it still cannot be.
fn retry_refused(root: &Path, key: &StoreKey) -> Result<(), String> {
    let record = root.join(REFUSED);
    let Ok(relative) = fs::read_to_string(&record) else {
        return Ok(());
    };
    let path = root.join(relative.trim());
    if path.is_file() && matches!(sqlite_state(&path)?, FileState::Plain) {
        let copy = encrypt_copy(&path, &database_key(&path, key), &mut |_| Ok(()))?;
        for file in sqlite_files(&copy) {
            remove_if_there(&file)?;
        }
    }
    remove_if_there(&record)
}

/// Every regular file under `dir`, links not followed, in the order of
/// their names.
fn walk(dir: &Path, files: &mut Vec<PathBuf>) -> std::io::Result<()> {
    let mut entries = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let kind = entry.file_type()?;
        if kind.is_dir() {
            walk(&entry.path(), files)?;
        } else if kind.is_file() {
            files.push(entry.path());
        }
    }
    Ok(())
}

/// What a conversion that copies `bytes` needs free: the copies and some to
/// spare.
fn space_needed(bytes: u64) -> u64 {
    const SPARE: u64 = 64 * 1024 * 1024;
    bytes + bytes / 10 + SPARE
}

/// Fails, saying how much is missing, when the disk of `root` has too little
/// free for the conversion: before it changes anything.
fn check_space(root: &Path, bytes: u64) -> Result<(), String> {
    let needed = space_needed(bytes);
    #[cfg(test)]
    let free = tests::FREE_SPACE
        .with(|free| free.get())
        .or_else(|| free_space(root));
    #[cfg(not(test))]
    let free = free_space(root);
    // Where the system does not say, the conversion goes ahead and a copy
    // that does not fit fails as it would.
    let Some(free) = free else {
        return Ok(());
    };
    if free < needed {
        const MB: u64 = 1024 * 1024;
        return Err(format!(
            "the disk of {} has {} MB free, and encrypting the data needs {} MB",
            root.display(),
            free / MB,
            needed.div_ceil(MB)
        ));
    }
    Ok(())
}

/// The space free for this user on the disk of `path`.
#[cfg(unix)]
fn free_space(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt as _;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: a valid C string and room for the answer.
    if unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return None;
    }
    // SAFETY: filled in on success.
    let stat = unsafe { stat.assume_init() };
    #[allow(clippy::unnecessary_cast)]
    Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

/// The space free for this user on the disk of `path`.
#[cfg(windows)]
fn free_space(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt as _;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    // SAFETY: a valid wide string, and the out pointers are either valid or
    // null, as the call allows.
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free)
}

#[cfg(not(any(unix, windows)))]
fn free_space(_: &Path) -> Option<u64> {
    None
}

/// After a conversion failed: when it changed nothing yet, no file under the
/// folder encrypted, the folder says again that its data is kept in the
/// clear, as it is, and a copy it began goes. Answers whether it did; when
/// not, some of the data is encrypted and only finishing the conversion
/// opens it. A file that cannot be told counts as encrypted.
pub fn undo_if_untouched(root: &Path) -> Result<bool, String> {
    let Some(marker) = read_marker(root)? else {
        return Ok(true);
    };
    // Data upgraded from scheme 0 was encrypted before it began.
    if marker.keyed && (!marker.converting || marker.from_scheme_0) {
        return Ok(false);
    }
    let mut files = Vec::new();
    for dir in DATA_DIRS {
        let dir = root.join(dir);
        if dir.is_dir() {
            walk(&dir, &mut files).map_err(|e| format!("could not list {}: {e}", dir.display()))?;
        }
    }
    let mut copies = Vec::new();
    for path in &files {
        let relative = path.strip_prefix(root).unwrap_or(path);
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.ends_with(ENCRYPTING) {
            copies.push(path);
            continue;
        }
        // A value's write cut short (`.tmp`) counts as any value does: the
        // conversion seals it too.
        if is_sqlite_side_file(name) {
            continue;
        }
        let encrypted = if relative.starts_with(VALUES) {
            let bytes =
                fs::read(path).map_err(|e| format!("could not read {}: {e}", path.display()))?;
            is_sealed(&bytes)
        } else {
            matches!(sqlite_state(path)?, FileState::Encrypted)
        };
        if encrypted {
            return Ok(false);
        }
    }
    for copy in copies {
        remove_if_there(copy)?;
    }
    write_marker(root, &Marker::plain())?;
    Ok(true)
}

/// Whether `name` is a file SQLite keeps beside a database: its journal,
/// its write-ahead log or the log's index.
fn is_sqlite_side_file(name: &str) -> bool {
    ["-wal", "-shm", "-journal"]
        .iter()
        .any(|end| name.ends_with(end))
}

enum FileState {
    /// An SQLite database in the clear.
    Plain,
    /// Neither in the clear nor anything known: an encrypted database.
    Encrypted,
    /// No bytes at all: nothing to hide.
    Empty,
    /// Something else in the clear.
    Other,
}

/// What `path` holds, from its first bytes.
fn sqlite_state(path: &Path) -> Result<FileState, String> {
    let mut header = [0u8; 16];
    let mut file =
        fs::File::open(path).map_err(|e| format!("could not read {}: {e}", path.display()))?;
    let mut read = 0;
    while read < header.len() {
        match file.read(&mut header[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(e) => return Err(format!("could not read {}: {e}", path.display())),
        }
    }
    let named_db = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.starts_with("sqlite") || e == "db");
    Ok(if read == 0 {
        FileState::Empty
    } else if read == header.len() && &header == SQLITE_HEADER {
        FileState::Plain
    } else if named_db {
        FileState::Encrypted
    } else {
        FileState::Other
    })
}

/// SQLCipher's raw key, as SQL text.
fn raw_key(key: &[u8; 32]) -> zeroize::Zeroizing<String> {
    let mut text = zeroize::Zeroizing::new(String::with_capacity(70));
    text.push_str("x'");
    for byte in key {
        use std::fmt::Write as _;
        let _ = write!(text, "{byte:02x}");
    }
    text.push('\'');
    text
}

/// Opens the database at `path`, made when there is none: an SQLCipher
/// file under `key`, or one in the clear without a key. Fails when the file
/// does not open with that key, or when this build of SQLite cannot
/// encrypt.
pub fn open_database(path: &Path, key: Option<&[u8; 32]>) -> Result<rusqlite::Connection, String> {
    let failed = |e: &dyn std::fmt::Display| format!("could not open {}: {e}", path.display());
    let conn = rusqlite::Connection::open(path).map_err(|e| failed(&e))?;
    if let Some(key) = key {
        let pragma = zeroize::Zeroizing::new(format!("PRAGMA key = \"{}\";", *raw_key(key)));
        conn.execute_batch(&pragma).map_err(|e| failed(&e))?;
        let cipher: Option<String> = conn
            .query_row("PRAGMA cipher_version", [], |row| row.get(0))
            .ok();
        if cipher.is_none() {
            return Err(failed(&"this build of SQLite cannot encrypt"));
        }
    }
    // A wrong key, or a key for a file in the clear, shows on the first read.
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |row| {
        row.get::<_, i64>(0)
    })
    .map_err(|e| failed(&e))?;
    Ok(conn)
}

/// Makes an encrypted copy of the database at `path` under `key` beside it,
/// durable and checked, and answers where.
fn encrypt_copy(
    path: &Path,
    key: &[u8; 32],
    at: &mut dyn FnMut(Step) -> Result<(), String>,
) -> Result<PathBuf, String> {
    use rusqlite::Connection;
    let failed = |what: &str, e: &dyn std::fmt::Display| {
        format!("could not encrypt {} ({what}): {e}", path.display())
    };
    #[cfg(test)]
    tests::COPIES.with(|copies| copies.set(copies.get() + 1));
    let mut copy_name = path.file_name().expect("a file").to_os_string();
    copy_name.push(ENCRYPTING);
    let copy = path.with_file_name(copy_name);
    for stale in sqlite_files(&copy) {
        remove_if_there(&stale)?;
    }
    {
        // Opening it rolls back a journal a crash left and reading the log
        // takes it in: the copy then holds every committed write.
        let conn = Connection::open(path).map_err(|e| failed("open", &e))?;
        let busy: i64 = conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))
            .map_err(|e| failed("checkpoint", &e))?;
        if busy != 0 {
            return Err(failed("checkpoint", &"the database is in use"));
        }
        let pragma = |name: &str| -> Result<i64, String> {
            conn.query_row(&format!("PRAGMA main.{name}"), [], |r| r.get(0))
                .map_err(|e| failed(name, &e))
        };
        let user_version = pragma("user_version")?;
        let application_id = pragma("application_id")?;
        let auto_vacuum = pragma("auto_vacuum")?;
        let copy_text = copy.to_str().ok_or_else(|| failed("path", &"not UTF-8"))?;
        let attach = zeroize::Zeroizing::new(format!(
            "ATTACH DATABASE ?1 AS encrypted KEY \"{}\"",
            *raw_key(key)
        ));
        conn.execute(&attach, [copy_text])
            .map_err(|e| failed("attach", &e))?;
        let cipher: Option<String> = conn
            .query_row("PRAGMA encrypted.cipher_version", [], |r| r.get(0))
            .ok();
        if cipher.is_none_or(|v| v.is_empty()) {
            return Err(failed(
                "cipher",
                &"this build of SQLite cannot encrypt databases",
            ));
        }
        conn.execute_batch(&format!(
            "PRAGMA encrypted.auto_vacuum = {auto_vacuum};
             SELECT sqlcipher_export('encrypted');
             PRAGMA encrypted.user_version = {user_version};
             PRAGMA encrypted.application_id = {application_id};
             DETACH DATABASE encrypted;"
        ))
        .map_err(|e| failed("export", &e))?;
    }
    sync_file(&copy).map_err(|e| failed("sync", &e))?;
    // The copy opens with the key and holds what the database holds.
    {
        let conn = Connection::open(&copy).map_err(|e| failed("check", &e))?;
        let pragma = zeroize::Zeroizing::new(format!("PRAGMA key = \"{}\";", *raw_key(key)));
        conn.execute_batch(&pragma)
            .map_err(|e| failed("check", &e))?;
        conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| {
            r.get::<_, i64>(0)
        })
        .map_err(|e| failed("check", &e))?;
    }
    at(Step::CopyWritten)?;
    Ok(copy)
}

/// Puts the encrypted `copy` of the file at `path` in its place, durably.
fn put_in_place(
    copy: &Path,
    path: &Path,
    database: bool,
    at: &mut dyn FnMut(Step) -> Result<(), String>,
) -> Result<(), String> {
    let failed = |what: &str, e: &dyn std::fmt::Display| {
        format!("could not encrypt {} ({what}): {e}", path.display())
    };
    if database {
        // The database's log was taken in when its copy was made and is
        // gone with its last connection; what is left of it is nothing the
        // copy needs, and must not be read with the copy.
        for side in sqlite_files(path).into_iter().skip(1) {
            remove_if_there(&side)?;
        }
    }
    rename_patiently(copy, path).map_err(|e| failed("rename", &e))?;
    sync_dir(path).map_err(|e| failed("sync", &e))?;
    at(if database {
        Step::DatabaseDone
    } else {
        Step::ValueDone
    })
}

/// A database and the files SQLite keeps beside it.
fn sqlite_files(path: &Path) -> Vec<PathBuf> {
    let mut files = vec![path.to_owned()];
    for end in ["-wal", "-shm", "-journal"] {
        let mut name = path.file_name().expect("a file").to_os_string();
        name.push(end);
        files.push(path.with_file_name(name));
    }
    files
}

/// Seals the value saved in `path` into a copy beside it, if it is in the
/// clear, and answers where.
fn seal_copy(
    path: &Path,
    key: &StoreKey,
    at: &mut dyn FnMut(Step) -> Result<(), String>,
) -> Result<Option<PathBuf>, String> {
    let bytes = fs::read(path).map_err(|e| format!("could not read {}: {e}", path.display()))?;
    if is_sealed(&bytes) {
        return Ok(None);
    }
    let bytes = zeroize::Zeroizing::new(bytes);
    let name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("{} has no name", path.display()))?;
    let sealed = key.seal(name, &bytes)?;
    let mut copy_name = path.file_name().expect("a file").to_os_string();
    copy_name.push(ENCRYPTING);
    let copy = path.with_file_name(copy_name);
    write_durably(&copy, &sealed)
        .map_err(|e| format!("could not write {}: {e}", copy.display()))?;
    at(Step::ValueWritten)?;
    Ok(Some(copy))
}

/// Replaces the file at `path` with `bytes`, atomically and durably.
pub fn replace_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut copy_name = path.file_name().expect("a file").to_os_string();
    copy_name.push(".tmp");
    let copy = path.with_file_name(copy_name);
    write_durably(&copy, bytes)?;
    rename_patiently(&copy, path)?;
    sync_dir(path)
}

/// Renames `from` to `to`, replacing it. On Windows a file just written is
/// often held for a moment by whatever scans it (an antivirus, the search
/// indexer), and a rename meanwhile is refused: it is tried again for up to
/// two seconds.
pub fn rename_patiently(from: &Path, to: &Path) -> std::io::Result<()> {
    rename_retrying(from, to, std::time::Duration::from_secs(2))
}

fn rename_retrying(from: &Path, to: &Path, patience: std::time::Duration) -> std::io::Result<()> {
    const NAP: std::time::Duration = std::time::Duration::from_millis(100);
    let started = std::time::Instant::now();
    loop {
        match fs::rename(from, to) {
            Err(e) if held_by_another(&e) && started.elapsed() + NAP <= patience => {
                std::thread::sleep(NAP);
            }
            other => return other,
        }
    }
}

/// Whether the system refused for a moment because another process has the
/// file open: on Windows, access denied, a sharing or a lock violation.
fn held_by_another(error: &std::io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

fn write_durably(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

fn sync_file(path: &Path) -> std::io::Result<()> {
    fs::OpenOptions::new().write(true).open(path)?.sync_all()
}

/// Makes a rename in the folder of `path` durable, where the system allows.
/// Windows has no such call for a folder: NTFS journals a rename before the
/// writes that follow it, and a rename lost to a power cut leaves the file
/// as it was, which the next start converts again; the marker only says the
/// conversion is done after every file is.
fn sync_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        fs::File::open(dir)?.sync_all()?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn remove_if_there(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("could not remove {}: {e}", path.display())),
    }
}

#[cfg(test)]
mod tests {
    use std::{
        path::{Path, PathBuf},
        sync::OnceLock,
    };

    use matrix_sdk::{
        Client, SqliteStoreConfig, config::SyncSettings, ruma::room_id,
        test_utils::mocks::MatrixMockServer,
    };
    use serde_json::json;

    use super::*;
    use crate::host::{Host, native::DirHost};

    thread_local! {
        /// The free space a conversion on this thread finds, for a test.
        pub(super) static FREE_SPACE: std::cell::Cell<Option<u64>> =
            const { std::cell::Cell::new(None) };
        /// How many encrypted copies of databases this thread began.
        pub(super) static COPIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    /// What the data holds that must never be found in the clear on disk.
    const SECRETS: &[&str] = &[
        "syt_conversion_secret_token",
        "a message nobody may read on disk",
        "Room Name Kept Secret",
        "@index-owner-secret:example.org",
        "example:localhost",
    ];
    const ROOM: &str = "!secret-room:example.org";

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dirac-conversion-{name}-{}",
            crate::util::random_id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn login_dir(root: &Path) -> PathBuf {
        root.join("stores").join("slot").join("login")
    }

    /// A data folder as the app's versions before store keys left it: the
    /// SDK's stores with a room and a message in them, a search index, and
    /// saved values, all in the clear. Made once, copied for each test.
    fn plain_template() -> &'static Path {
        static TEMPLATE: OnceLock<PathBuf> = OnceLock::new();
        TEMPLATE.get_or_init(|| {
            std::thread::spawn(|| {
                tokio::runtime::Runtime::new()
                    .unwrap()
                    .block_on(make_plain_folder(&temp("template")))
            })
            .join()
            .unwrap()
        })
    }

    async fn make_plain_folder(root: &Path) -> PathBuf {
        let host = DirHost::new(root, "Dirac test");
        host.save(
            "session/slot",
            &json!({ "accessToken": SECRETS[0] }).to_string(),
        )
        .await
        .unwrap();
        host.save("accounts", "[\"slot\"]").await.unwrap();
        // A write cut short, as a crash leaves one.
        fs::write(
            root.join("values").join("session_slot.tmp"),
            json!({ "accessToken": SECRETS[0] }).to_string(),
        )
        .unwrap();
        let location = login_dir(root);
        {
            let server = MatrixMockServer::new().await;
            let store = location.clone();
            let client = server
                .client_builder()
                .on_builder(move |builder| builder.sqlite_store(store, None))
                .build()
                .await;
            let room_id = room_id!("!secret-room:example.org");
            server
                .mock_sync()
                .ok_json(json!({
                    "next_batch": "first",
                    "rooms": { "join": { room_id: {
                        "state": { "events": [{
                            "type": "m.room.name", "event_id": "$name", "state_key": "",
                            "sender": "@writer:example.org", "origin_server_ts": 1,
                            "content": { "name": SECRETS[2] },
                        }] },
                        "timeline": { "events": [{
                            "type": "m.room.message", "event_id": "$message",
                            "sender": "@writer:example.org", "origin_server_ts": 2,
                            "content": { "msgtype": "m.text", "body": SECRETS[1] },
                        }] },
                    } } }
                }))
                .mock_once()
                .mount()
                .await;
            client.sync_once(SyncSettings::default()).await.unwrap();
            // The event cache stores what the sync brought on its own task.
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            drop(client);
        }
        let mut index = dirac_index::Index::open(
            &location.join(crate::account::search::FILE),
            dirac_index::Journal::Wal,
        )
        .unwrap();
        assert!(index.claim(SECRETS[3]).unwrap());
        drop(index);
        // The stores' connections close on tasks of their own.
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        root.to_owned()
    }

    /// A copy of the plain data folder.
    fn plain_folder(name: &str) -> PathBuf {
        let root = temp(name);
        copy_dir(plain_template(), &root);
        root
    }

    fn copy_dir(from: &Path, to: &Path) {
        fs::create_dir_all(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_dir(&entry.path(), &target);
            } else {
                fs::copy(entry.path(), target).unwrap();
            }
        }
    }

    /// Every file under `root` holding one of the secrets in the clear.
    fn in_the_clear(root: &Path) -> Vec<String> {
        let mut files = Vec::new();
        walk(root, &mut files).unwrap();
        let mut found = Vec::new();
        for file in files {
            let bytes = fs::read(&file).unwrap();
            for secret in SECRETS {
                if bytes.windows(secret.len()).any(|w| w == secret.as_bytes()) {
                    found.push(format!("{} holds {secret}", file.display()));
                }
            }
        }
        found
    }

    /// Everything the plain folder held reads back with `key`, as the
    /// backend reads it.
    async fn reads_back(root: &Path, key: &StoreKey) {
        let host = DirHost::new(root, "Dirac test").with_store_key(Some(key.clone()));
        let session = host.load("session/slot").await.unwrap().unwrap();
        assert!(session.contains(SECRETS[0]));
        assert_eq!(
            host.load("accounts").await.unwrap().as_deref(),
            Some("[\"slot\"]")
        );
        assert!(
            host.load_unsaved("session/slot")
                .await
                .unwrap()
                .unwrap()
                .contains(SECRETS[0]),
            "a write cut short is still there to take in"
        );
        let location = login_dir(root);
        let database_key = key.sdk_stores();
        let client = Client::builder()
            .homeserver_url("http://localhost:1")
            .sqlite_store_with_config_and_cache_path(
                SqliteStoreConfig::new(&location).database_key(Some(&database_key)),
                None::<&str>,
            )
            .build()
            .await
            .expect("the converted stores open with the key");
        use matrix_sdk::StateStoreExt as _;
        let name = client
            .state_store()
            .get_state_event_static::<matrix_sdk::ruma::events::room::name::RoomNameEventContent>(
                &matrix_sdk::ruma::OwnedRoomId::try_from(ROOM).unwrap(),
            )
            .await
            .unwrap();
        assert!(name.is_some(), "the room's state is still there");
        drop(client);
        let mut index = dirac_index::Index::open_keyed(
            &location.join(crate::account::search::FILE),
            dirac_index::Journal::Wal,
            Some(&key.search_index()),
        )
        .expect("the converted index opens with its key");
        assert!(index.claim(SECRETS[3]).unwrap(), "same owner as before");
        assert!(!index.claim("@someone-else:example.org").unwrap());
    }

    #[tokio::test]
    async fn a_folder_kept_in_the_clear_is_encrypted_and_reads_as_before() {
        let root = plain_folder("whole");
        assert!(
            !in_the_clear(&root).is_empty(),
            "the plain folder shows the secrets"
        );
        let key = StoreKey::generate().unwrap();
        let converted = encrypt_folder(&root, &key).unwrap();
        assert_eq!(converted.values, 3, "{converted:?}");
        assert!(converted.databases >= 3, "{converted:?}");
        assert_eq!(in_the_clear(&root), Vec::<String>::new());
        assert_eq!(
            read_marker(&root).unwrap(),
            Some(Marker::keyed(&key, false))
        );
        let mut files = Vec::new();
        walk(&root, &mut files).unwrap();
        assert!(
            files
                .iter()
                .all(|f| !f.to_string_lossy().contains(ENCRYPTING)),
            "no copy is left: {files:?}"
        );
        reads_back(&root, &key).await;
        // Once done, a start finds nothing left to do.
        assert_eq!(encrypt_folder(&root, &key).unwrap(), Converted::default());
        // Another key is refused, and changes nothing.
        let other = StoreKey::generate().unwrap();
        assert!(encrypt_folder(&root, &other).is_err());
        assert_eq!(
            read_marker(&root).unwrap(),
            Some(Marker::keyed(&key, false))
        );
        let _ = fs::remove_dir_all(&root);
    }

    /// The process converting holds the folder's lock (`lock_root`), whose
    /// file Windows does not let it read through another handle; and what
    /// lies beside the data in the folder is not the backend's to convert.
    #[tokio::test]
    async fn only_the_data_is_converted_while_the_lock_is_held() {
        let root = plain_folder("locked");
        let lock = crate::host::native::lock_root(&root, std::time::Duration::ZERO).unwrap();
        let beside = root.join("beside.sqlite3");
        rusqlite::Connection::open(&beside)
            .unwrap()
            .execute_batch("CREATE TABLE t (x); INSERT INTO t VALUES ('not ours');")
            .unwrap();
        let before = fs::read(&beside).unwrap();
        let key = StoreKey::generate().unwrap();
        let converted = encrypt_folder(&root, &key).unwrap();
        assert!(converted.databases >= 3, "{converted:?}");
        assert_eq!(converted.other, Vec::<String>::new());
        assert_eq!(fs::read(&beside).unwrap(), before, "left as it was");
        drop(lock);
        fs::remove_file(&beside).unwrap();
        assert_eq!(in_the_clear(&root), Vec::<String>::new());
        reads_back(&root, &key).await;
        let _ = fs::remove_dir_all(&root);
    }

    /// A conversion stopped before it encrypted any file is undone: the
    /// folder says again that it is kept in the clear, and the app can run
    /// on it so. Every copy is made before the first takes its file's
    /// place, so only a stop after that leaves it to be finished.
    #[tokio::test]
    async fn a_conversion_that_changed_nothing_yet_is_undone() {
        for (step, undone) in [
            (Step::Started, true),
            (Step::CopyWritten, true),
            (Step::DatabaseDone, false),
            (Step::ValueWritten, true),
            (Step::ValueDone, false),
        ] {
            let root = plain_folder("undo");
            let key = StoreKey::generate().unwrap();
            assert!(
                encrypt_folder_with(&root, &key, &mut |at| {
                    if at == step {
                        Err("stopped".to_owned())
                    } else {
                        Ok(())
                    }
                })
                .is_err()
            );
            assert_eq!(undo_if_untouched(&root).unwrap(), undone, "{step:?}");
            let mut files = Vec::new();
            walk(&root, &mut files).unwrap();
            if undone {
                assert_eq!(read_marker(&root).unwrap(), Some(Marker::plain()));
                assert!(
                    files
                        .iter()
                        .all(|f| !f.to_string_lossy().ends_with(ENCRYPTING)),
                    "{step:?}: the copy begun goes: {files:?}"
                );
                assert!(!in_the_clear(&root).is_empty(), "as it was");
            } else {
                assert_eq!(read_marker(&root).unwrap(), Some(Marker::keyed(&key, true)));
                encrypt_folder(&root, &key).unwrap();
                assert_eq!(in_the_clear(&root), Vec::<String>::new());
                assert!(!undo_if_untouched(&root).unwrap(), "done is done");
            }
            let _ = fs::remove_dir_all(&root);
        }
    }

    /// Without room for the copy of the largest database, a conversion
    /// fails before it changes anything, and says how much is missing.
    #[tokio::test]
    async fn a_conversion_without_room_changes_nothing() {
        let root = plain_folder("full");
        let key = StoreKey::generate().unwrap();
        FREE_SPACE.with(|free| free.set(Some(1024 * 1024)));
        let failed = encrypt_folder(&root, &key);
        FREE_SPACE.with(|free| free.set(None));
        let why = failed.unwrap_err();
        assert!(why.contains("1 MB free"), "{why}");
        assert_eq!(read_marker(&root).unwrap(), None);
        assert!(!in_the_clear(&root).is_empty(), "as it was");
        encrypt_folder(&root, &key).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    /// Data keyed before there were schemes, or under another, is refused
    /// with that said, and left as it is.
    #[tokio::test]
    async fn data_keyed_under_another_scheme_is_refused() {
        let root = plain_folder("scheme");
        let key = StoreKey::generate().unwrap();
        let old = Marker {
            scheme: 0,
            ..Marker::keyed(&key, false)
        };
        write_marker(&root, &old).unwrap();
        assert!(
            !fs::read_to_string(root.join(MARKER))
                .unwrap()
                .contains("scheme")
        );
        let why = encrypt_folder(&root, &key).unwrap_err();
        assert!(why.contains("another version of Dirac"), "{why}");
        assert!(old.check_scheme().is_err());
        assert!(Marker::keyed(&key, false).check_scheme().is_ok());
        assert!(Marker::plain().check_scheme().is_ok());
        assert_eq!(read_marker(&root).unwrap(), Some(old));
        assert!(!in_the_clear(&root).is_empty(), "as it was");
        let _ = fs::remove_dir_all(&root);
    }

    /// A file another process holds for a moment, as a scanner does on
    /// Windows, is renamed once it lets go.
    #[cfg(windows)]
    #[test]
    fn a_rename_waits_for_a_file_held_for_a_moment() {
        use std::os::windows::fs::OpenOptionsExt as _;
        let root = temp("held");
        let from = root.join("copy");
        let to = root.join("file");
        fs::write(&from, b"new").unwrap();
        fs::write(&to, b"old").unwrap();
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&from)
            .unwrap();
        assert!(
            fs::rename(&from, &to).is_err(),
            "a held file is not renamed at once"
        );
        let letting_go = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(500));
            drop(held);
        });
        rename_patiently(&from, &to).unwrap();
        letting_go.join().unwrap();
        assert_eq!(fs::read(&to).unwrap(), b"new");
        let _ = fs::remove_dir_all(&root);
    }

    /// Stopped as a crash would stop it at any of its points, a conversion
    /// leaves the marker saying so and every file whole, and the next start
    /// finishes it with nothing lost.
    #[tokio::test]
    async fn a_conversion_cut_short_anywhere_finishes_on_the_next_start() {
        let steps = [
            Step::Started,
            Step::CopyWritten,
            Step::DatabaseDone,
            Step::ValueWritten,
            Step::ValueDone,
            Step::FilesDone,
        ];
        for step in steps {
            for nth in 1..=6 {
                let root = plain_folder("cut");
                let key = StoreKey::generate().unwrap();
                let mut seen = 0;
                let stopped = encrypt_folder_with(&root, &key, &mut |at| {
                    if at == step {
                        seen += 1;
                        if seen == nth {
                            return Err("stopped".to_owned());
                        }
                    }
                    Ok(())
                });
                if seen < nth {
                    // The step comes fewer times than this.
                    stopped.unwrap();
                    let _ = fs::remove_dir_all(&root);
                    break;
                }
                assert!(stopped.is_err());
                assert_eq!(
                    read_marker(&root).unwrap(),
                    Some(Marker::keyed(&key, true)),
                    "stopped at {step:?} #{nth}: the folder says it is not done"
                );
                encrypt_folder(&root, &key).unwrap();
                assert_eq!(in_the_clear(&root), Vec::<String>::new(), "{step:?} #{nth}");
                reads_back(&root, &key).await;
                let _ = fs::remove_dir_all(&root);
            }
        }
    }

    /// The process killed at each point of a conversion, and at moments
    /// that fall wherever they fall: the next start finishes it.
    #[tokio::test]
    async fn a_conversion_killed_anywhere_finishes_on_the_next_start() {
        use std::io::BufRead as _;
        let exe = std::env::current_exe().unwrap();
        // Every step/nth is covered exhaustively in-process by
        // `a_conversion_cut_short_anywhere_finishes_on_the_next_start`; test
        // real SIGKILL recovery at the key persistence boundaries + a timed kill.
        let runs: Vec<(Option<(&str, usize)>, u64)> = vec![
            (Some(("CopyWritten", 1)), 0),
            (Some(("DatabaseDone", 1)), 0),
            (Some(("ValueDone", 1)), 0),
            (Some(("FilesDone", 1)), 0),
            (None, 10),
        ];
        for (stop, delay) in runs {
            let root = plain_folder("killed");
            let key = StoreKey::generate().unwrap();
            let mut child = std::process::Command::new(&exe)
                .args([
                    "--exact",
                    "store_conversion::tests::conversion_child",
                    "--ignored",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .env("DIRAC_CONVERSION_ROOT", &root)
                .env("DIRAC_CONVERSION_KEY", &*key.to_hex())
                .env(
                    "DIRAC_CONVERSION_STOP",
                    stop.map(|(s, n)| format!("{s}:{n}")).unwrap_or_default(),
                )
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            if stop.is_some() {
                let stdout = child.stdout.take().unwrap();
                let mut lines = std::io::BufReader::new(stdout).lines();
                // It says where it holds, or ends having never got there.
                while let Some(Ok(line)) = lines.next() {
                    if line.contains("conversion holds") {
                        break;
                    }
                }
            } else {
                std::thread::sleep(std::time::Duration::from_millis(delay));
            }
            let _ = child.kill();
            let _ = child.wait();
            encrypt_folder(&root, &key).unwrap();
            assert_eq!(
                in_the_clear(&root),
                Vec::<String>::new(),
                "{stop:?} {delay}"
            );
            reads_back(&root, &key).await;
            let _ = fs::remove_dir_all(&root);
        }
    }

    /// The files under the data folders and what they come to: all of them,
    /// and those still in the clear (with a database's log).
    fn sizes(root: &Path) -> (u64, u64) {
        let mut files = Vec::new();
        for dir in DATA_DIRS {
            if root.join(dir).is_dir() {
                walk(&root.join(dir), &mut files).unwrap();
            }
        }
        let (mut all, mut clear) = (0, 0);
        for file in files {
            let bytes = fs::read(&file).unwrap();
            all += bytes.len() as u64;
            let name = file.to_string_lossy().into_owned();
            let main = name.strip_suffix("-wal").unwrap_or(&name);
            let plain = if file.starts_with(root.join(VALUES)) {
                !is_sealed(&bytes)
            } else {
                fs::read(main).is_ok_and(|b| b.starts_with(SQLITE_HEADER))
                    && !name.ends_with("-shm")
            };
            if plain {
                clear += bytes.len() as u64;
            }
        }
        (all, clear)
    }

    /// A conversion resumed after some files were encrypted needs room only
    /// for what is left: one that counted the whole folder could refuse
    /// every start, with the data neither encrypted nor openable.
    #[tokio::test]
    async fn a_resumed_conversion_needs_room_only_for_what_is_left() {
        let root = plain_folder("resumed");
        let key = StoreKey::generate().unwrap();
        let mut done = 0;
        assert!(
            encrypt_folder_with(&root, &key, &mut |at| {
                if at == Step::DatabaseDone {
                    done += 1;
                    if done == 2 {
                        return Err("stopped".to_owned());
                    }
                }
                Ok(())
            })
            .is_err()
        );
        let (all, clear) = sizes(&root);
        let free = space_needed(clear) + 1;
        assert!(free < space_needed(all), "{clear} of {all} is left");
        FREE_SPACE.with(|space| space.set(Some(free)));
        let resumed = encrypt_folder(&root, &key);
        FREE_SPACE.with(|space| space.set(None));
        resumed.unwrap();
        assert_eq!(in_the_clear(&root), Vec::<String>::new());
        reads_back(&root, &key).await;
        let _ = fs::remove_dir_all(&root);
    }

    /// A database the export refuses fails the conversion, and the next one
    /// tries it alone first rather than copying every other database again;
    /// once it is gone, or fixed, the conversion goes through.
    #[tokio::test]
    async fn a_database_that_cannot_be_encrypted_is_tried_alone_next_time() {
        let root = plain_folder("refused");
        let broken = root.join("stores").join("slot").join("zz-broken.sqlite3");
        let mut bytes = SQLITE_HEADER.to_vec();
        bytes.extend(std::iter::repeat_n(0xa5u8, 8192));
        fs::write(&broken, &bytes).unwrap();
        let key = StoreKey::generate().unwrap();
        COPIES.with(|copies| copies.set(0));
        let why = encrypt_folder(&root, &key).unwrap_err();
        assert!(why.contains("zz-broken"), "{why}");
        assert!(COPIES.with(|copies| copies.get()) > 1);
        assert!(undo_if_untouched(&root).unwrap());
        for _ in 0..2 {
            COPIES.with(|copies| copies.set(0));
            let again = encrypt_folder(&root, &key).unwrap_err();
            assert!(again.contains("zz-broken"), "{again}");
            assert_eq!(
                COPIES.with(|copies| copies.get()),
                1,
                "only the refused one"
            );
            assert!(undo_if_untouched(&root).unwrap());
            assert!(!in_the_clear(&root).is_empty(), "as it was");
        }
        fs::remove_file(&broken).unwrap();
        encrypt_folder(&root, &key).unwrap();
        assert!(!root.join(REFUSED).exists());
        assert_eq!(in_the_clear(&root), Vec::<String>::new());
        let _ = fs::remove_dir_all(&root);
    }

    /// A value's write cut short that the conversion sealed counts as
    /// encrypted: the folder is not said to be in the clear over it.
    #[tokio::test]
    async fn a_sealed_write_cut_short_counts_as_encrypted() {
        let root = plain_folder("sealed-tmp");
        let key = StoreKey::generate().unwrap();
        write_marker(&root, &Marker::keyed(&key, true)).unwrap();
        fs::write(
            root.join(VALUES).join("session_slot.tmp"),
            key.seal("session_slot", b"cut short").unwrap(),
        )
        .unwrap();
        assert!(!undo_if_untouched(&root).unwrap());
        assert_eq!(read_marker(&root).unwrap(), Some(Marker::keyed(&key, true)));
        let _ = fs::remove_dir_all(&root);
    }

    /// A server data folder as the server kept it under the first scheme:
    /// values sealed under their keys, the SDK's stores in plain files with
    /// their values encrypted with the store key, the search index SQLCipher
    /// under its own key, and the marker beside the folder.
    async fn scheme_0_folder(key: &StoreKey) -> (PathBuf, PathBuf) {
        let marker_dir = temp("scheme-0");
        let root = marker_dir.join("backend");
        fs::create_dir_all(root.join(VALUES)).unwrap();
        for (name, value) in [
            (
                "session/slot",
                json!({ "accessToken": SECRETS[0] }).to_string(),
            ),
            ("accounts", "[\"slot\"]".to_owned()),
        ] {
            fs::write(
                root.join(VALUES).join(format!("{}.json", value_name(name))),
                key.seal(name, value.as_bytes()).unwrap(),
            )
            .unwrap();
        }
        let location = login_dir(&root);
        {
            let server = MatrixMockServer::new().await;
            let store = location.clone();
            let sdk_key = key.sdk_stores();
            let client = server
                .client_builder()
                .on_builder(move |builder| {
                    builder.sqlite_store_with_config_and_cache_path(
                        SqliteStoreConfig::new(&store).key(Some(&sdk_key[..])),
                        None::<&str>,
                    )
                })
                .build()
                .await;
            let room_id = room_id!("!secret-room:example.org");
            server
                .mock_sync()
                .ok_json(json!({
                    "next_batch": "first",
                    "rooms": { "join": { room_id: {
                        "state": { "events": [{
                            "type": "m.room.name", "event_id": "$name", "state_key": "",
                            "sender": "@writer:example.org", "origin_server_ts": 1,
                            "content": { "name": SECRETS[2] },
                        }] },
                    } } }
                }))
                .mock_once()
                .mount()
                .await;
            client.sync_once(SyncSettings::default()).await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            drop(client);
        }
        let mut index = dirac_index::Index::open_keyed(
            &location.join(crate::account::search::FILE),
            dirac_index::Journal::Wal,
            Some(&key.search_index()),
        )
        .unwrap();
        assert!(index.claim(SECRETS[3]).unwrap());
        drop(index);
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let old = Marker {
            scheme: 0,
            ..Marker::keyed(key, false)
        };
        write_marker(&marker_dir, &old).unwrap();
        (marker_dir, root)
    }

    /// The server's data under the first scheme is brought to this one in
    /// place, also after a stop part way, and reads as before: the stores'
    /// files are SQLCipher files, with their values still encrypted inside.
    #[tokio::test]
    async fn data_the_server_kept_under_the_first_scheme_is_upgraded() {
        let key = StoreKey::generate().unwrap();
        let (marker_dir, root) = scheme_0_folder(&key).await;
        let plain_files = |root: &Path| {
            let mut files = Vec::new();
            walk(&root.join("stores"), &mut files).unwrap();
            files
                .into_iter()
                .filter(|f| fs::read(f).unwrap().starts_with(SQLITE_HEADER))
                .count()
        };
        assert!(plain_files(&root) >= 2, "the stores' files are plain");
        // Another key changes nothing.
        let other = StoreKey::generate().unwrap();
        assert!(upgrade_folder(&marker_dir, &root, &other).is_err());
        // The desktop's conversion does not take it.
        assert!(encrypt_folder(&marker_dir, &key).is_err());
        // Stopped after its first database, as a crash would.
        assert!(
            upgrade_folder_with(&marker_dir, &root, &key, &mut |at| {
                if at == Step::DatabaseDone {
                    Err("stopped".to_owned())
                } else {
                    Ok(())
                }
            })
            .is_err()
        );
        let halfway = read_marker(&marker_dir).unwrap().unwrap();
        assert!(halfway.converting && halfway.from_scheme_0 && halfway.scheme == SCHEME);
        assert!(
            !undo_if_untouched(&marker_dir).unwrap(),
            "never said to be in the clear"
        );
        let converted = upgrade_folder(&marker_dir, &root, &key).unwrap();
        assert!(converted.databases >= 1, "{converted:?}");
        assert_eq!(converted.values, 0, "the values stay as they are");
        assert_eq!(plain_files(&root), 0);
        assert_eq!(
            read_marker(&marker_dir).unwrap(),
            Some(Marker {
                from_scheme_0: true,
                ..Marker::keyed(&key, false)
            })
        );
        assert_eq!(
            upgrade_folder(&marker_dir, &root, &key).unwrap(),
            Converted::default(),
            "done is done"
        );
        // It reads back as the server reads it.
        let host = DirHost::new(&root, "Dirac test")
            .with_store_key(Some(key.clone()))
            .with_scheme_0_inside(true);
        assert!(
            host.load("session/slot")
                .await
                .unwrap()
                .unwrap()
                .contains(SECRETS[0])
        );
        assert_eq!(
            host.load("accounts").await.unwrap().as_deref(),
            Some("[\"slot\"]")
        );
        host.save("accounts", "[\"slot\",\"other\"]").await.unwrap();
        assert_eq!(
            host.load("accounts").await.unwrap().as_deref(),
            Some("[\"slot\",\"other\"]")
        );
        let client = Client::builder()
            .homeserver_url("http://localhost:1")
            .sqlite_store_with_config_and_cache_path(
                crate::account::store_config(&host, login_dir(&root)),
                None::<&str>,
            )
            .build()
            .await
            .expect("the upgraded stores open");
        use matrix_sdk::StateStoreExt as _;
        let name = client
            .state_store()
            .get_state_event_static::<matrix_sdk::ruma::events::room::name::RoomNameEventContent>(
                &matrix_sdk::ruma::OwnedRoomId::try_from(ROOM).unwrap(),
            )
            .await
            .unwrap();
        assert!(name.is_some(), "the room's state is still there");
        drop(client);
        let mut index = dirac_index::Index::open_keyed(
            &login_dir(&root).join(crate::account::search::FILE),
            dirac_index::Journal::Wal,
            Some(&key.search_index()),
        )
        .unwrap();
        assert!(index.claim(SECRETS[3]).unwrap(), "same owner as before");
        let _ = fs::remove_dir_all(&marker_dir);
    }

    /// Run by `a_conversion_killed_anywhere_finishes_on_the_next_start` in
    /// a process of its own, which it kills.
    #[test]
    #[ignore = "run as a child process by another test"]
    fn conversion_child() {
        let Ok(root) = std::env::var("DIRAC_CONVERSION_ROOT") else {
            return;
        };
        let key = StoreKey::from_hex(&std::env::var("DIRAC_CONVERSION_KEY").unwrap()).unwrap();
        let stop = std::env::var("DIRAC_CONVERSION_STOP").unwrap_or_default();
        let (step, nth) = stop
            .split_once(':')
            .map(|(s, n)| (s.to_owned(), n.parse::<usize>().unwrap()))
            .unwrap_or_default();
        let mut seen = 0;
        let _ = encrypt_folder_with(Path::new(&root), &key, &mut |at| {
            if format!("{at:?}") == step {
                seen += 1;
                if seen == nth {
                    println!("conversion holds at {step} #{nth}");
                    std::io::Write::flush(&mut std::io::stdout()).unwrap();
                    std::thread::sleep(std::time::Duration::from_secs(60));
                }
            }
            Ok(())
        });
    }
}
