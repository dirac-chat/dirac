//! Where pre-fetched media is kept: one SQLite database for the
//! bookkeeping and one folder of files named by random IDs. No media ID,
//! room or event ever names a file. One store per host: the user's limits
//! cover every account, and each row names its account.
//!
//! On a host with a store key the database is encrypted with SQLCipher under
//! it and each file is sealed under its media key. On a host without one the
//! bookkeeping is in the clear, like the event cache beside it, which holds
//! the same rooms, events and media addresses; the files are the bytes the
//! homeserver sent, so that an encrypted room's are still encrypted, with a
//! key that is kept nowhere here. Nothing decrypted is ever written then: a
//! thumbnail made here of an encrypted picture is sealed with a key made from
//! the picture's own, and one in the clear is refused (`Put::NotSealed`).
//!
//! Every call is synchronous and short; callers run them off the async
//! threads (`tokio::task::spawn_blocking`).

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

use rusqlite::{Connection, OptionalExtension, params};

use super::evict::{self, Item};
use crate::store_key::{SEAL_LEN, StoreKey};

/// The pools of the cache, each with its own budget and its own eviction.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Pool {
    /// Thumbnails fetched from the homeserver: the events' own, the
    /// homeserver's, videos' posters.
    Thumb = 0,
    /// Thumbnails made here.
    Generated = 1,
    /// Full pictures and stickers.
    Full = 2,
    Video = 3,
}

impl Pool {
    pub const ALL: [Pool; 4] = [Pool::Thumb, Pool::Generated, Pool::Full, Pool::Video];

    fn from_i64(n: i64) -> Option<Self> {
        Self::ALL.into_iter().find(|p| *p as i64 == n)
    }
}

/// The byte budget of each pool.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Budgets([u64; 4]);

/// The least a thumbnail pool gets, however small the picture storage.
const MIN_THUMBS: u64 = 64 * 1024 * 1024;
const MIN_GENERATED: u64 = 32 * 1024 * 1024;

impl Budgets {
    /// The pools of `pictures` bytes of picture storage and `videos` bytes
    /// of video storage: fetched thumbnails get a tenth of the pictures',
    /// thumbnails made here a twentieth, full pictures the rest.
    pub fn new(pictures: u64, videos: u64) -> Self {
        let thumb = (pictures / 10).max(MIN_THUMBS).min(pictures);
        let generated = (pictures / 20).max(MIN_GENERATED).min(pictures - thumb);
        let full = pictures - thumb - generated;
        Self([thumb, generated, full, videos])
    }

    pub fn of(&self, pool: Pool) -> u64 {
        self.0[pool as usize]
    }
}

/// What a request asks for of a piece of media.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Format {
    File,
    /// A thumbnail: `crop` or not (`scale`), and its size.
    Thumbnail {
        crop: bool,
        width: u32,
        height: u32,
    },
}

impl Format {
    fn columns(&self) -> (Option<&'static str>, u32, u32) {
        match self {
            Format::File => (None, 0, 0),
            Format::Thumbnail {
                crop,
                width,
                height,
            } => (Some(if *crop { "crop" } else { "scale" }), *width, *height),
        }
    }
}

/// What is known of an entry before it is stored.
#[derive(Clone, Debug)]
pub struct Meta {
    pub pool: Pool,
    pub account: String,
    pub room_id: String,
    pub event_id: String,
    pub sender: String,
    pub mxc: String,
    pub format: Format,
    /// The bytes are the homeserver's, still encrypted with the file's own
    /// Matrix key (decrypted when served); or a thumbnail made here, sealed
    /// with a key made from that one (`StoreKey::of_a_picture`).
    pub encrypted: bool,
    /// When the event was sent, in milliseconds.
    pub event_ts: u64,
    /// The room's weight in the fair share (`evict::Item::weight`).
    pub weight: u32,
}

/// An entry read back.
#[derive(Debug)]
pub struct Cached {
    pub body: zeroize::Zeroizing<Vec<u8>>,
    pub encrypted: bool,
}

/// What became of a `put`.
#[derive(Debug, PartialEq, Eq)]
pub enum Put {
    Stored,
    /// The same media in the same form is kept already.
    Had,
    /// Larger than a sixteenth of its pool (`evict::admits`).
    TooLarge,
    /// Made of an entry that is no longer kept for its event
    /// (`put_derived`): not stored.
    Orphaned,
    /// Made here and in the clear, on a host without a store key: not
    /// stored.
    NotSealed,
    /// Its room was set to Never while it was fetched: not kept.
    Unwanted,
}

/// How much one pool holds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PoolUsage {
    pub bytes: u64,
    pub entries: u64,
}

pub struct Store {
    files: PathBuf,
    key: Option<StoreKey>,
    inner: Mutex<Inner>,
}

struct Inner {
    db: Connection,
    budgets: Budgets,
    /// What each pool holds, kept here rather than summed at every write.
    usage: [PoolUsage; 4],
}

const SCHEMA: i64 = 2;

const DATABASE: &str = "prefetch.sqlite3";
/// The database that takes `DATABASE`'s place once it holds what is carried
/// over from it (`carry_over`).
const NEXT_DATABASE: &str = "prefetch-next.sqlite3";
/// What every SQLite file that is not encrypted starts with.
const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";

impl Store {
    /// Opens the store in `dir`, creating it. With a store key the database
    /// is encrypted with it; a build whose SQLite cannot encrypt refuses
    /// then, rather than keep the bookkeeping in the clear.
    ///
    /// A store kept before without a key is begun anew with one: its media
    /// go, being only copies, and the settings, the rooms' choices and the
    /// network use are carried over. A store kept with another key, or with
    /// one where none is given, cannot be read by anyone here, and is begun
    /// anew with nothing.
    pub fn open(dir: &Path, key: Option<&StoreKey>, budgets: Budgets) -> Result<Self, String> {
        let db_key = key.map(StoreKey::prefetch_db);
        let db_key = db_key.as_deref();
        std::fs::create_dir_all(dir).map_err(|e| format!("making the media cache: {e}"))?;
        finish_carrying_over(dir)?;
        let open = || {
            match (kept_in(&dir.join(DATABASE))?, db_key) {
                (Kept::Clear, Some(db_key)) => carry_over(dir, db_key)?,
                (Kept::Encrypted, db_key) if !opens(&dir.join(DATABASE), db_key)? => {
                    tracing::warn!("the media cache was kept with another key: begun anew");
                    remove_database(&dir.join(DATABASE))?;
                }
                _ => {}
            }
            Self::open_with(dir, key, budgets, db_key)
        };
        match open() {
            // Only copies are kept here, and what the user chose, which is
            // taken over where it can be read. Without it nothing is fetched
            // until it is chosen again: nothing worth going without the
            // pre-fetch, or a server not starting, for good.
            Err(error) if error.contains(DAMAGED) => {
                let left = readable(&dir.join(DATABASE), db_key);
                let read: Vec<&str> = left.iter().map(|(table, ..)| *table).collect();
                tracing::error!(%error, ?read, "the media cache is begun anew");
                remove_database(&dir.join(DATABASE))?;
                let store = open()?;
                {
                    let mut inner = store.inner.lock().unwrap();
                    let adding = inner.db.transaction().map_err(sql)?;
                    for (table, columns, rows) in left {
                        add_rows(&adding, table, columns, rows).map_err(sql)?;
                    }
                    adding.commit().map_err(sql)?;
                }
                Ok(store)
            }
            opened => opened,
        }
    }

    /// Whether what is kept here is encrypted with a store key. Where it is
    /// not, a thumbnail made of an encrypted picture is sealed with a key
    /// made from the picture's.
    pub fn is_sealed(&self) -> bool {
        self.key.is_some()
    }

    /// The store with its database in the clear and its files still
    /// sealed: for tests, where SQLite is not built as SQLCipher.
    #[cfg(any(test, feature = "test-hooks"))]
    pub fn open_for_tests(dir: &Path, key: &StoreKey, budgets: Budgets) -> Result<Self, String> {
        Self::open_with(dir, Some(key), budgets, None)
    }

    fn open_with(
        dir: &Path,
        key: Option<&StoreKey>,
        budgets: Budgets,
        db_key: Option<&[u8; 32]>,
    ) -> Result<Self, String> {
        let files = dir.join("files");
        std::fs::create_dir_all(&files).map_err(|e| format!("making the media cache: {e}"))?;
        let db = Connection::open(dir.join(DATABASE))
            .map_err(|e| format!("opening the media cache: {e}"))?;
        if let Some(db_key) = db_key {
            apply_key(&db, db_key)?;
        }
        set_up(&db).map_err(sql)?;
        check_settings(&db).map_err(sql)?;
        let store = Self {
            files,
            key: key.cloned(),
            inner: Mutex::new(Inner {
                db,
                budgets,
                usage: Default::default(),
            }),
        };
        store.tidy()?;
        Ok(store)
    }

    /// Makes the files and the rows agree, after a stop between writing
    /// one and the other: a file without a row, or a row without a file,
    /// goes. Then counts what each pool holds.
    fn tidy(&self) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        let mut known = std::collections::HashSet::new();
        {
            let mut rows = inner
                .db
                .prepare("SELECT id, file FROM entry")
                .map_err(sql)?;
            let mut missing = Vec::new();
            let mut query = rows.query([]).map_err(sql)?;
            while let Some(row) = query.next().map_err(sql)? {
                let id: i64 = row.get(0).map_err(sql)?;
                let file: String = row.get(1).map_err(sql)?;
                if self.files.join(&file).is_file() {
                    known.insert(file);
                } else {
                    missing.push(id);
                }
            }
            drop(query);
            drop(rows);
            for id in missing {
                inner
                    .db
                    .execute("DELETE FROM entry WHERE id = ?1", [id])
                    .map_err(sql)?;
            }
        }
        if let Ok(entries) = std::fs::read_dir(&self.files) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !known.contains(&name) {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        inner.usage = count(&inner.db)?;
        Ok(())
    }

    /// Stores `body` as `meta` says, then cleans its pool if that took it
    /// over its budget. `now` is in milliseconds.
    pub fn put(&self, meta: &Meta, body: &[u8], now: u64) -> Result<Put, String> {
        self.put_made_of(meta, body, now, None)
    }

    /// `put` of an entry made of another (a thumbnail made here of the
    /// file, `mxc` in `format`): stored only while that one is still kept
    /// for the same event, checked under the same lock as the insert, so a
    /// deletion of the event meanwhile leaves nothing of it.
    pub fn put_derived(
        &self,
        meta: &Meta,
        body: &[u8],
        now: u64,
        mxc: &str,
        format: &Format,
    ) -> Result<Put, String> {
        self.put_made_of(meta, body, now, Some((mxc, format)))
    }

    fn put_made_of(
        &self,
        meta: &Meta,
        body: &[u8],
        now: u64,
        parent: Option<(&str, &Format)>,
    ) -> Result<Put, String> {
        let (method, width, height) = meta.format.columns();
        if meta.pool == Pool::Generated && self.key.is_none() && !meta.encrypted && !body.is_empty()
        {
            return Ok(Put::NotSealed);
        }
        {
            let inner = self.inner.lock().unwrap();
            if !evict::admits(body.len() as u64, inner.budgets.of(meta.pool)) {
                return Ok(Put::TooLarge);
            }
            if find_exact(&inner.db, &meta.account, &meta.mxc, &meta.format)?.is_some() {
                return Ok(Put::Had);
            }
        }
        // Sealed and written before the bookkeeping is locked: a large file
        // does not hold up every read meanwhile.
        let name = random_name()?;
        let sealed = match &self.key {
            Some(key) => std::borrow::Cow::Owned(key.seal_media(&name, body)?),
            None => std::borrow::Cow::Borrowed(body),
        };
        let path = self.files.join(&name);
        write_whole(&self.files, &name, &sealed)
            .map_err(|e| format!("writing to the media cache: {e}"))?;
        drop(sealed);
        let mut inner = self.inner.lock().unwrap();
        let budget = inner.budgets.of(meta.pool);
        // Another write of the same media may have come first.
        if find_exact(&inner.db, &meta.account, &meta.mxc, &meta.format)?.is_some() {
            let _ = std::fs::remove_file(&path);
            return Ok(Put::Had);
        }
        if let Some((mxc, format)) = parent {
            let kept = match find_exact(&inner.db, &meta.account, mxc, format)? {
                Some(id) => inner
                    .db
                    .query_row("SELECT event_id FROM entry WHERE id = ?1", [id], |r| {
                        r.get::<_, String>(0)
                    })
                    .optional()
                    .map_err(sql)?
                    .is_some_and(|event_id| event_id == meta.event_id),
                None => false,
            };
            if !kept {
                let _ = std::fs::remove_file(&path);
                return Ok(Put::Orphaned);
            }
        }
        let inserted = inner.db.execute(
            "INSERT INTO entry (file, pool, account, room_id, event_id, sender, mxc, method,
               width, height, encrypted, bytes, event_ts, stored_at, last_access, weight)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, NULL, ?15)",
            params![
                name,
                meta.pool as i64,
                meta.account,
                meta.room_id,
                meta.event_id,
                meta.sender,
                meta.mxc,
                method,
                width,
                height,
                meta.encrypted,
                body.len() as i64,
                meta.event_ts as i64,
                now as i64,
                meta.weight,
            ],
        );
        if let Err(error) = inserted {
            let _ = std::fs::remove_file(&path);
            return Err(sql(error));
        }
        let usage = &mut inner.usage[meta.pool as usize];
        usage.bytes += body.len() as u64;
        usage.entries += 1;
        if inner.usage[meta.pool as usize].bytes > budget {
            self.clean(&mut inner, meta.pool, now)?;
        }
        Ok(Put::Stored)
    }

    /// The entry that answers a request for `mxc` in `format`, for
    /// `account`: the same file, or a `scale` thumbnail at least as large in
    /// both directions (the smallest such). Reading it counts as a use.
    pub fn get(
        &self,
        account: &str,
        mxc: &str,
        format: &Format,
        now: u64,
    ) -> Result<Option<Cached>, String> {
        let found = {
            let inner = self.inner.lock().unwrap();
            let found = find(&inner.db, account, mxc, format)?;
            // A full disk takes no note of the use, and keeps nothing from
            // being read.
            if let Some(Found { id, .. }) = &found
                && let Err(error) = inner.db.execute(
                    "UPDATE entry SET last_access = ?1 WHERE id = ?2",
                    params![now as i64, id],
                )
            {
                tracing::debug!(%error, "could not note a use of the media cache");
            }
            found
        };
        let Some(Found {
            id,
            file,
            encrypted,
            bytes,
        }) = found
        else {
            return Ok(None);
        };
        let sealed = match std::fs::read(self.files.join(&file)) {
            Ok(sealed) => sealed,
            // Evicted between the lookup and the read.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("reading the media cache: {error}")),
        };
        // Cut short by a stop of the machine: it is let go, or it would
        // answer in place of the whole file, and keep that from being stored.
        let whole = bytes + self.key.as_ref().map_or(0, |_| SEAL_LEN as u64);
        if sealed.len() as u64 != whole {
            tracing::warn!("a file of the media cache was damaged on the disk");
            self.remove_where("id = ?1", params![id])?;
            return Ok(None);
        }
        let body = match &self.key {
            Some(key) => key.open_media(&file, &sealed)?,
            None => zeroize::Zeroizing::new(sealed),
        };
        Ok(Some(Cached { body, encrypted }))
    }

    /// What is known of the entry kept of `mxc` in exactly `format` for
    /// `account`, and its size: for an entry made of it that goes when it
    /// goes.
    pub fn meta(
        &self,
        account: &str,
        mxc: &str,
        format: &Format,
    ) -> Result<Option<(Meta, u64)>, String> {
        let inner = self.inner.lock().unwrap();
        let Some(id) = find_exact(&inner.db, account, mxc, format)? else {
            return Ok(None);
        };
        inner
            .db
            .query_row(
                "SELECT pool, room_id, event_id, sender, encrypted, event_ts, weight, bytes
                   FROM entry WHERE id = ?1",
                [id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, bool>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, i64>(6)?,
                        r.get::<_, i64>(7)?,
                    ))
                },
            )
            .optional()
            .map_err(sql)
            .map(|row| {
                row.and_then(
                    |(pool, room_id, event_id, sender, encrypted, ts, weight, bytes)| {
                        let meta = Meta {
                            pool: Pool::from_i64(pool)?,
                            account: account.to_owned(),
                            room_id,
                            event_id,
                            sender,
                            mxc: mxc.to_owned(),
                            format: format.clone(),
                            encrypted,
                            event_ts: ts as u64,
                            weight: weight as u32,
                        };
                        Some((meta, bytes as u64))
                    },
                )
            })
    }

    /// Whether an entry answers `mxc` in `format` for `account`.
    pub fn has(&self, account: &str, mxc: &str, format: &Format) -> Result<bool, String> {
        let inner = self.inner.lock().unwrap();
        Ok(find(&inner.db, account, mxc, format)?.is_some())
    }

    /// Deletes every entry of an event (a redaction).
    pub fn remove_event(&self, account: &str, event_id: &str) -> Result<u64, String> {
        self.remove_where("account = ?1 AND event_id = ?2", params![account, event_id])
    }

    /// Deletes every entry of a room (left or forgotten).
    pub fn remove_room(&self, account: &str, room_id: &str) -> Result<u64, String> {
        self.remove_where("account = ?1 AND room_id = ?2", params![account, room_id])
    }

    /// Deletes every entry a user sent (ignored).
    pub fn remove_sender(&self, account: &str, sender: &str) -> Result<u64, String> {
        self.remove_where("account = ?1 AND sender = ?2", params![account, sender])
    }

    /// Deletes every entry of an account (signed out or removed).
    pub fn remove_account(&self, account: &str) -> Result<u64, String> {
        self.remove_where("account = ?1", params![account])
    }

    /// Deletes everything.
    pub fn clear(&self) -> Result<u64, String> {
        self.remove_where("1", params![])
    }

    fn remove_where(
        &self,
        condition: &str,
        params: &[&dyn rusqlite::ToSql],
    ) -> Result<u64, String> {
        let mut inner = self.inner.lock().unwrap();
        let rows: Vec<(i64, String, i64, i64)> = {
            let mut statement = inner
                .db
                .prepare(&format!(
                    "SELECT id, file, pool, bytes FROM entry WHERE {condition}"
                ))
                .map_err(sql)?;
            statement
                .query_map(params, |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .map_err(sql)?
                .collect::<Result<_, _>>()
                .map_err(sql)?
        };
        self.delete(&mut inner, &rows)?;
        Ok(rows.len() as u64)
    }

    /// Deletes rows and their files, file first: a row whose file is gone
    /// answers nothing, and `tidy` takes the row away at the next start.
    fn delete(&self, inner: &mut Inner, rows: &[(i64, String, i64, i64)]) -> Result<(), String> {
        for (id, file, pool, bytes) in rows {
            match std::fs::remove_file(self.files.join(file)) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(format!("deleting from the media cache: {error}")),
            }
            inner
                .db
                .execute("DELETE FROM entry WHERE id = ?1", [id])
                .map_err(sql)?;
            if let Some(pool) = Pool::from_i64(*pool) {
                let usage = &mut inner.usage[pool as usize];
                usage.bytes = usage.bytes.saturating_sub(*bytes as u64);
                usage.entries = usage.entries.saturating_sub(1);
            }
        }
        Ok(())
    }

    /// Cleans `pool` down to `evict::CLEAN_TO` of its budget.
    fn clean(&self, inner: &mut Inner, pool: Pool, now: u64) -> Result<(), String> {
        let budget = inner.budgets.of(pool);
        let items: Vec<(Item<(String, String)>, String)> = {
            let mut statement = inner
                .db
                .prepare(
                    "SELECT id, account, room_id, event_ts, bytes, last_access, weight, file
                     FROM entry WHERE pool = ?1",
                )
                .map_err(sql)?;
            statement
                .query_map([pool as i64], |r| {
                    Ok((
                        Item {
                            id: r.get(0)?,
                            room: (r.get(1)?, r.get(2)?),
                            event_ts: r.get::<_, i64>(3)?.max(0) as u64,
                            bytes: r.get::<_, i64>(4)?.max(0) as u64,
                            last_access: r.get::<_, Option<i64>>(5)?.map(|t| t.max(0) as u64),
                            weight: r.get(6)?,
                        },
                        r.get(7)?,
                    ))
                })
                .map_err(sql)?
                .collect::<Result<_, _>>()
                .map_err(sql)?
        };
        let rule: Vec<_> = items.iter().map(|(item, _)| item.clone()).collect();
        let target = (budget as f64 * evict::CLEAN_TO) as u64;
        let evicted: std::collections::HashSet<i64> =
            evict::evict(&rule, target, now).into_iter().collect();
        let rows: Vec<_> = items
            .into_iter()
            .filter(|(item, _)| evicted.contains(&item.id))
            .map(|(item, file)| (item.id, file, pool as i64, item.bytes as i64))
            .collect();
        self.delete(inner, &rows)
    }

    /// Sets the pools' budgets, cleaning at once each pool now over its own.
    pub fn set_budgets(&self, budgets: Budgets, now: u64) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        inner.budgets = budgets;
        for pool in Pool::ALL {
            if inner.usage[pool as usize].bytes > budgets.of(pool) {
                self.clean(&mut inner, pool, now)?;
            }
        }
        Ok(())
    }

    /// Adds `bytes` received in the local hour `hour` (`meter::hour_key`),
    /// and forgets hours before `forget_before`.
    pub fn add_usage(&self, hour: &str, bytes: u64, forget_before: &str) -> Result<(), String> {
        let inner = self.inner.lock().unwrap();
        inner
            .db
            .execute(
                "INSERT INTO usage (hour, bytes) VALUES (?1, ?2)
                 ON CONFLICT (hour) DO UPDATE SET bytes = bytes + excluded.bytes",
                params![hour, bytes as i64],
            )
            .map_err(sql)?;
        inner
            .db
            .execute("DELETE FROM usage WHERE hour < ?1", [forget_before])
            .map_err(sql)?;
        Ok(())
    }

    /// Every hour's usage recorded.
    pub fn usage_by_hour(&self) -> Result<Vec<(String, u64)>, String> {
        let inner = self.inner.lock().unwrap();
        let mut statement = inner
            .db
            .prepare("SELECT hour, bytes FROM usage")
            .map_err(sql)?;
        statement
            .query_map([], |r| Ok((r.get(0)?, r.get::<_, i64>(1)?.max(0) as u64)))
            .map_err(sql)?
            .collect::<Result<_, _>>()
            .map_err(sql)
    }

    /// A setting kept as text.
    pub fn setting(&self, name: &str) -> Result<Option<String>, String> {
        let inner = self.inner.lock().unwrap();
        inner
            .db
            .query_row("SELECT value FROM setting WHERE name = ?1", [name], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql)
    }

    pub fn set_setting(&self, name: &str, value: &str) -> Result<(), String> {
        let inner = self.inner.lock().unwrap();
        inner
            .db
            .execute(
                "INSERT INTO setting (name, value) VALUES (?1, ?2)
                 ON CONFLICT (name) DO UPDATE SET value = excluded.value",
                params![name, value],
            )
            .map_err(sql)?;
        Ok(())
    }

    /// Every setting whose name starts with `prefix`, as (name, value).
    pub fn settings_with_prefix(&self, prefix: &str) -> Result<Vec<(String, String)>, String> {
        let inner = self.inner.lock().unwrap();
        let mut statement = inner
            .db
            .prepare("SELECT name, value FROM setting WHERE substr(name, 1, ?1) = ?2")
            .map_err(sql)?;
        let len = prefix.chars().count() as i64;
        statement
            .query_map(params![len, prefix], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(sql)?
            .collect::<Result<_, _>>()
            .map_err(sql)
    }

    /// Deletes a setting by name.
    pub fn delete_setting(&self, name: &str) -> Result<(), String> {
        let inner = self.inner.lock().unwrap();
        inner
            .db
            .execute("DELETE FROM setting WHERE name = ?1", [name])
            .map_err(sql)?;
        Ok(())
    }

    /// Records that the account in `slot` is `account`, so that deleting the
    /// slot's stores deletes what was kept for it.
    pub fn note_slot(&self, slot: &str, account: &str) -> Result<(), String> {
        let inner = self.inner.lock().unwrap();
        inner
            .db
            .execute(
                "INSERT INTO slot_account (slot, account) VALUES (?1, ?2)
                 ON CONFLICT (slot) DO UPDATE SET account = excluded.account",
                params![slot, account],
            )
            .map_err(sql)?;
        Ok(())
    }

    /// Deletes everything kept for the account in `slot`, and its choices.
    pub fn forget_slot(&self, slot: &str) -> Result<(), String> {
        let account: Option<String> = {
            let inner = self.inner.lock().unwrap();
            inner
                .db
                .query_row(
                    "SELECT account FROM slot_account WHERE slot = ?1",
                    [slot],
                    |r| r.get(0),
                )
                .optional()
                .map_err(sql)?
        };
        let Some(account) = account else {
            return Ok(());
        };
        self.remove_account(&account)?;
        let inner = self.inner.lock().unwrap();
        inner
            .db
            .execute("DELETE FROM room_choice WHERE account = ?1", [&account])
            .map_err(sql)?;
        inner
            .db
            .execute(
                "DELETE FROM setting WHERE name = ?1",
                [format!("linkPreviews:{account}")],
            )
            .map_err(sql)?;
        inner
            .db
            .execute("DELETE FROM slot_account WHERE slot = ?1", [slot])
            .map_err(sql)?;
        Ok(())
    }

    /// Every room's own choice, as (account, room, choice).
    pub fn room_choices(&self) -> Result<Vec<(String, String, String)>, String> {
        let inner = self.inner.lock().unwrap();
        let mut statement = inner
            .db
            .prepare("SELECT account, room_id, choice FROM room_choice")
            .map_err(sql)?;
        statement
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(sql)?
            .collect::<Result<_, _>>()
            .map_err(sql)
    }

    /// Sets a room's own choice; None takes it away (the room follows the
    /// defaults).
    pub fn set_room_choice(
        &self,
        account: &str,
        room_id: &str,
        choice: Option<&str>,
    ) -> Result<(), String> {
        let inner = self.inner.lock().unwrap();
        match choice {
            Some(choice) => inner.db.execute(
                "INSERT INTO room_choice (account, room_id, choice) VALUES (?1, ?2, ?3)
                 ON CONFLICT (account, room_id) DO UPDATE SET choice = excluded.choice",
                params![account, room_id, choice],
            ),
            None => inner.db.execute(
                "DELETE FROM room_choice WHERE account = ?1 AND room_id = ?2",
                params![account, room_id],
            ),
        }
        .map_err(sql)?;
        Ok(())
    }

    pub fn budgets(&self) -> Budgets {
        self.inner.lock().unwrap().budgets
    }

    /// What each pool holds.
    pub fn usage(&self) -> [PoolUsage; 4] {
        self.inner.lock().unwrap().usage
    }
}

fn find_exact(
    db: &Connection,
    account: &str,
    mxc: &str,
    format: &Format,
) -> Result<Option<i64>, String> {
    let (method, width, height) = format.columns();
    db.query_row(
        "SELECT id FROM entry WHERE account = ?1 AND mxc = ?2 AND method IS ?3
           AND width = ?4 AND height = ?5",
        params![account, mxc, method, width, height],
        |r| r.get(0),
    )
    .optional()
    .map_err(sql)
}

/// The entry that answers a request.
struct Found {
    id: i64,
    file: String,
    encrypted: bool,
    /// How long what it holds is.
    bytes: u64,
}

fn find(
    db: &Connection,
    account: &str,
    mxc: &str,
    format: &Format,
) -> Result<Option<Found>, String> {
    let (method, width, height) = format.columns();
    let row = |r: &rusqlite::Row<'_>| {
        Ok(Found {
            id: r.get(0)?,
            file: r.get(1)?,
            encrypted: r.get(2)?,
            bytes: r.get::<_, i64>(3)?.max(0) as u64,
        })
    };
    match method {
        Some("scale") => {
            if let Some(hit) = db
                .query_row(
                    "SELECT id, file, encrypted, bytes FROM entry
                     WHERE account = ?1 AND mxc = ?2 AND method = 'scale'
                       AND width >= ?3 AND height >= ?4
                     ORDER BY width * height LIMIT 1",
                    params![account, mxc, width, height],
                    row,
                )
                .optional()
                .map_err(sql)?
            {
                return Ok(Some(hit));
            }
            // An event's own `thumbnail_url` or poster is stored as a whole
            // file in `Pool::Thumb`; answer any `scale` thumbnail request for
            // it (e.g. the image viewer's gallery strip) without hitting the
            // homeserver again. Never fall back to `Pool::Full`.
            db.query_row(
                "SELECT id, file, encrypted, bytes FROM entry
                 WHERE account = ?1 AND mxc = ?2 AND pool = ?3 AND method IS NULL
                   AND width = 0 AND height = 0",
                params![account, mxc, Pool::Thumb as i64],
                row,
            )
            .optional()
            .map_err(sql)
        }
        _ => db
            .query_row(
                "SELECT id, file, encrypted, bytes FROM entry
                 WHERE account = ?1 AND mxc = ?2 AND method IS ?3
                   AND width = ?4 AND height = ?5",
                params![account, mxc, method, width, height],
                row,
            )
            .optional()
            .map_err(sql),
    }
}

fn count(db: &Connection) -> Result<[PoolUsage; 4], String> {
    let mut usage = [PoolUsage::default(); 4];
    let mut statement = db
        .prepare("SELECT pool, COALESCE(SUM(bytes), 0), COUNT(*) FROM entry GROUP BY pool")
        .map_err(sql)?;
    let rows = statement
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })
        .map_err(sql)?;
    for row in rows {
        let (pool, bytes, entries) = row.map_err(sql)?;
        if let Some(pool) = Pool::from_i64(pool) {
            usage[pool as usize] = PoolUsage {
                bytes: bytes.max(0) as u64,
                entries: entries.max(0) as u64,
            };
        }
    }
    Ok(usage)
}

/// How the database at a path is kept.
#[derive(Debug, PartialEq, Eq)]
enum Kept {
    Nothing,
    Clear,
    Encrypted,
}

fn kept_in(database: &Path) -> Result<Kept, String> {
    use std::io::Read;
    let mut start = Vec::new();
    match std::fs::File::open(database) {
        Ok(file) => file
            .take(SQLITE_HEADER.len() as u64)
            .read_to_end(&mut start)
            .map_err(|e| format!("opening the media cache: {e}"))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Kept::Nothing),
        Err(error) => return Err(format!("opening the media cache: {error}")),
    };
    Ok(if start.is_empty() {
        Kept::Nothing
    } else if start == SQLITE_HEADER {
        Kept::Clear
    } else {
        Kept::Encrypted
    })
}

/// Whether the encrypted database at `path` opens with `key`. Only an answer
/// that says it does not counts as that: any other failure is one.
fn opens(path: &Path, key: Option<&[u8; 32]>) -> Result<bool, String> {
    let Some(key) = key else {
        return Ok(false);
    };
    let db = Connection::open(path).map_err(|e| format!("opening the media cache: {e}"))?;
    apply_key(&db, key)?;
    match db.query_row("SELECT COUNT(*) FROM sqlite_master", [], |r| {
        r.get::<_, i64>(0)
    }) {
        Ok(_) => Ok(true),
        Err(error) if error.sqlite_error_code() == Some(rusqlite::ErrorCode::NotADatabase) => {
            Ok(false)
        }
        Err(error) => Err(sql(error)),
    }
}

/// Deletes a database with the files SQLite keeps beside it. Its media go
/// when the store is opened, having no rows (`Store::tidy`).
fn remove_database(path: &Path) -> Result<(), String> {
    for beside in ["-wal", "-shm", "-journal", ""] {
        let mut name = path.as_os_str().to_owned();
        name.push(beside);
        match std::fs::remove_file(&name) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("deleting from the media cache: {error}")),
        }
    }
    Ok(())
}

/// The tables that hold more than what is known of the media, with their
/// columns: a database that takes another's place takes them over.
const CARRIED: [(&str, &str); 4] = [
    ("usage", "hour, bytes"),
    ("setting", "name, value"),
    ("room_choice", "account, room_id, choice"),
    ("slot_account", "slot, account"),
];

type Rows = Vec<Vec<rusqlite::types::Value>>;

fn rows_of(db: &Connection, table: &str, columns: &str) -> rusqlite::Result<Rows> {
    let count = columns.split(',').count();
    db.prepare(&format!("SELECT {columns} FROM {table}"))?
        .query_map([], |row| (0..count).map(|column| row.get(column)).collect())?
        .collect()
}

fn add_rows(db: &Connection, table: &str, columns: &str, rows: Rows) -> rusqlite::Result<()> {
    let places = vec!["?"; columns.split(',').count()].join(", ");
    let mut adding = db.prepare(&format!(
        "INSERT INTO {table} ({columns}) VALUES ({places})"
    ))?;
    for row in rows {
        adding.execute(rusqlite::params_from_iter(row))?;
    }
    Ok(())
}

/// The `CARRIED` tables of a damaged database that are still whole. The
/// settings only with the rooms' choices: they may say to fetch, and would
/// from rooms it was said never to.
fn readable(path: &Path, db_key: Option<&[u8; 32]>) -> Vec<(&'static str, &'static str, Rows)> {
    let db_key = db_key.filter(|_| !matches!(kept_in(path), Ok(Kept::Clear)));
    let read = |table, columns| {
        // Each through a connection of its own: SQLCipher reads nothing more
        // through one that met a damaged page.
        let db = Connection::open(path).map_err(sql)?;
        if let Some(db_key) = db_key {
            apply_key(&db, db_key)?;
        }
        check_table(&db, table).map_err(sql)?;
        rows_of(&db, table, columns).map_err(sql)
    };
    let mut left: Vec<_> = CARRIED
        .into_iter()
        .filter_map(|(table, columns)| Some((table, columns, read(table, columns).ok()?)))
        .collect();
    if !left.iter().any(|(table, ..)| *table == "room_choice") {
        left.retain(|(table, ..)| *table != "setting");
    }
    left
}

/// Puts a database encrypted with `key` in the place of the one in the clear
/// in `dir`, with all of it but the media and their rows.
fn carry_over(dir: &Path, key: &[u8; 32]) -> Result<(), String> {
    let (from, next) = (dir.join(DATABASE), dir.join(NEXT_DATABASE));
    {
        let old = Connection::open(&from).map_err(sql)?;
        set_up(&old).map_err(sql)?;
        let mut new = Connection::open(&next).map_err(sql)?;
        apply_key(&new, key)?;
        set_up(&new).map_err(sql)?;
        let adding = new.transaction().map_err(sql)?;
        for (table, columns) in CARRIED {
            let rows = rows_of(&old, table, columns).map_err(sql)?;
            add_rows(&adding, table, columns, rows).map_err(sql)?;
        }
        adding.commit().map_err(sql)?;
        // One file, whole, before it takes the other's place.
        new.execute_batch("PRAGMA journal_mode = DELETE;")
            .map_err(sql)?;
    }
    remove_database(&from)?;
    std::fs::rename(&next, &from).map_err(|e| format!("opening the media cache: {e}"))?;
    tracing::info!("the media cache is kept encrypted from now on");
    Ok(())
}

/// Finishes a `carry_over` cut short: the new database is whole once the one
/// before it is gone, and is made again while that one is there.
fn finish_carrying_over(dir: &Path) -> Result<(), String> {
    let (from, next) = (dir.join(DATABASE), dir.join(NEXT_DATABASE));
    if !next.exists() {
        return Ok(());
    }
    if from.exists() {
        return remove_database(&next);
    }
    // What is left of the other's log is not this one's.
    remove_database(&from)?;
    std::fs::rename(&next, &from).map_err(|e| format!("opening the media cache: {e}"))
}

fn set_up(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA cache_size = -512;
         PRAGMA journal_size_limit = 2097152;",
    )?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version > SCHEMA {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
            Some("the media cache was made by a newer version of the app".to_owned()),
        ));
    }
    // Each step whole or not at all; one that an earlier version left part
    // way, when it was stopped or the disk was full, is finished.
    if version < 1 {
        db.execute_batch(
            "BEGIN IMMEDIATE;
             CREATE TABLE IF NOT EXISTS entry (
               id INTEGER PRIMARY KEY,
               file TEXT NOT NULL UNIQUE,
               pool INTEGER NOT NULL,
               account TEXT NOT NULL,
               room_id TEXT NOT NULL,
               event_id TEXT NOT NULL,
               sender TEXT NOT NULL,
               mxc TEXT NOT NULL,
               method TEXT,
               width INTEGER NOT NULL,
               height INTEGER NOT NULL,
               encrypted INTEGER NOT NULL,
               bytes INTEGER NOT NULL,
               event_ts INTEGER NOT NULL,
               stored_at INTEGER NOT NULL,
               last_access INTEGER,
               weight INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS entry_media ON entry (account, mxc);
             CREATE INDEX IF NOT EXISTS entry_event ON entry (account, event_id);
             CREATE INDEX IF NOT EXISTS entry_room ON entry (account, room_id);
             CREATE INDEX IF NOT EXISTS entry_sender ON entry (account, sender);
             CREATE INDEX IF NOT EXISTS entry_pool ON entry (pool);
             CREATE TABLE IF NOT EXISTS usage (hour TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS setting (name TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS room_choice (
               account TEXT NOT NULL,
               room_id TEXT NOT NULL,
               choice TEXT NOT NULL,
               PRIMARY KEY (account, room_id)
             );
             PRAGMA user_version = 1;
             COMMIT;",
        )?;
    }
    if version < 2 {
        db.execute_batch(
            "BEGIN IMMEDIATE;
             CREATE TABLE IF NOT EXISTS slot_account
               (slot TEXT PRIMARY KEY, account TEXT NOT NULL);
             PRAGMA user_version = 2;
             COMMIT;",
        )?;
    }
    Ok(())
}

/// Reads what a start reads besides the entries, so that damage to it is
/// found where the database can still be begun anew.
fn check_settings(db: &Connection) -> rusqlite::Result<()> {
    CARRIED
        .iter()
        .try_for_each(|(table, _)| check_table(db, table))
}

/// Fails for a table that is not whole, or whose index is not.
fn check_table(db: &Connection, table: &str) -> rusqlite::Result<()> {
    let check = format!("PRAGMA integrity_check({table})");
    let said: String = db.query_row(&check, [], |r| r.get(0))?;
    if said == "ok" {
        return Ok(());
    }
    Err(rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
        Some(said),
    ))
}

/// Keys the database for SQLCipher, and fails where SQLite is not SQLCipher.
fn apply_key(db: &Connection, key: &[u8; 32]) -> Result<(), String> {
    let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
    db.execute_batch(&format!("PRAGMA key = \"x'{hex}'\";"))
        .map_err(sql)?;
    let version: Option<String> = db.query_row("PRAGMA cipher_version", [], |r| r.get(0)).ok();
    if version.is_none_or(|v| v.is_empty()) {
        return Err("this build cannot encrypt the media cache".to_owned());
    }
    Ok(())
}

/// Writes `bytes` to the file `name` in `folder`, which is there whole or
/// not at all: what a full disk took of it is given back.
fn write_whole(folder: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    let part = folder.join(format!("{name}.part"));
    let written =
        std::fs::write(&part, bytes).and_then(|()| std::fs::rename(&part, folder.join(name)));
    if written.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    written
}

fn random_name() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// In the error of a database that SQLite cannot read: it is damaged, or
/// no database. Any other failure says nothing about what is stored.
const DAMAGED: &str = "its database is damaged";

fn sql(error: rusqlite::Error) -> String {
    match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase) => {
            format!("the media cache: {DAMAGED}: {error}")
        }
        _ => format!("the media cache: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MB: u64 = 1024 * 1024;

    fn dir() -> PathBuf {
        std::env::temp_dir().join(format!("dirac-prefetch-{}", random_name().unwrap()))
    }

    fn meta(pool: Pool, room: &str, event: &str, mxc: &str, ts: u64) -> Meta {
        Meta {
            pool,
            account: "@me:example.org".into(),
            room_id: room.into(),
            event_id: event.into(),
            sender: "@them:example.org".into(),
            mxc: mxc.into(),
            format: Format::File,
            encrypted: false,
            event_ts: ts,
            weight: 1,
        }
    }

    #[test]
    fn a_file_is_kept_sealed_and_read_back() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let store = Store::open_for_tests(&dir, &key, Budgets::new(1000 * MB, 1000 * MB)).unwrap();
        let body = b"zebracrossing picture bytes".repeat(10);
        let m = meta(Pool::Full, "!r:example.org", "$e", "mxc://example.org/a", 1);
        assert_eq!(store.put(&m, &body, 5).unwrap(), Put::Stored);
        assert_eq!(store.put(&m, &body, 6).unwrap(), Put::Had);
        let got = store
            .get("@me:example.org", "mxc://example.org/a", &Format::File, 7)
            .unwrap()
            .unwrap();
        assert_eq!(&got.body[..], &body[..]);
        assert!(!got.encrypted);
        // Another account does not see it.
        assert!(
            store
                .get(
                    "@other:example.org",
                    "mxc://example.org/a",
                    &Format::File,
                    7
                )
                .unwrap()
                .is_none()
        );
        for entry in std::fs::read_dir(dir.join("files")).unwrap() {
            let bytes = std::fs::read(entry.unwrap().path()).unwrap();
            assert!(!bytes.windows(13).any(|w| w == b"zebracrossing"));
        }
        assert_eq!(store.usage()[Pool::Full as usize].entries, 1);
        drop(store);
        // Another key opens nothing.
        let other = StoreKey::generate().unwrap();
        let store =
            Store::open_for_tests(&dir, &other, Budgets::new(1000 * MB, 1000 * MB)).unwrap();
        assert!(
            store
                .get("@me:example.org", "mxc://example.org/a", &Format::File, 8)
                .is_err()
        );
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Without a store key what the homeserver sent is kept as it came, an
    /// encrypted file still encrypted, and what is made of one only sealed.
    #[test]
    fn without_a_key_files_are_kept_as_they_came_and_nothing_made_of_them_in_the_clear() {
        let dir = dir();
        let budgets = Budgets::new(1000 * MB, 0);
        let store = Store::open(&dir, None, budgets).unwrap();
        assert!(!store.is_sealed());
        let mxc = "mxc://example.org/a";
        let mut file = meta(Pool::Full, "!a:x", "$1", mxc, 1);
        file.encrypted = true;
        store.put(&file, b"ciphertext", 1).unwrap();
        let got = store
            .get("@me:example.org", mxc, &Format::File, 2)
            .unwrap()
            .unwrap();
        assert_eq!(&got.body[..], b"ciphertext");
        assert!(got.encrypted);
        let thumbnail = made("!a:x", "$1", "@them:example.org", "mxc://example.org/a#k");
        assert_eq!(
            store
                .put_derived(&thumbnail, b"plaintext", 3, mxc, &Format::File)
                .unwrap(),
            Put::NotSealed
        );
        assert_eq!(std::fs::read_dir(dir.join("files")).unwrap().count(), 1);
        // Sealed by the caller; and the note that none can be made.
        let mut sealed = thumbnail.clone();
        sealed.encrypted = true;
        for (of, body) in [(&sealed, &b"sealed"[..]), (&thumbnail, &[])] {
            let mut of = of.clone();
            of.mxc.push(if body.is_empty() { '2' } else { '1' });
            assert_eq!(
                store.put_derived(&of, body, 3, mxc, &Format::File).unwrap(),
                Put::Stored
            );
            let got = store
                .get("@me:example.org", &of.mxc, &of.format, 4)
                .unwrap()
                .unwrap();
            assert_eq!((&got.body[..], got.encrypted), (body, of.encrypted));
        }
        drop(store);
        // As it was after a restart.
        let store = Store::open(&dir, None, budgets).unwrap();
        assert!(store.has("@me:example.org", mxc, &Format::File).unwrap());
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A start with the first store key keeps what the user chose, and no
    /// file kept before it; a store of another key is begun anew.
    #[cfg(feature = "sqlcipher")]
    #[test]
    fn a_first_key_keeps_the_choices_and_begins_the_media_anew() {
        let dir = dir();
        let budgets = Budgets::new(1000 * MB, 0);
        let files = || std::fs::read_dir(dir.join("files")).unwrap().count();
        let fill = |store: &Store| {
            store
                .put(&meta(Pool::Full, "!a:x", "$1", "mxc://x/1", 1), b"one", 1)
                .unwrap();
            store.set_setting("settings", "kept").unwrap();
            store
                .set_room_choice("@me:x", "!a:x", Some("never"))
                .unwrap();
            store.note_slot("slot", "@me:x").unwrap();
            store.add_usage("2026010100", 7, "").unwrap();
        };
        let chosen = |store: &Store| {
            assert_eq!(store.setting("settings").unwrap().as_deref(), Some("kept"));
            assert_eq!(store.room_choices().unwrap().len(), 1);
            assert_eq!(
                store.usage_by_hour().unwrap(),
                [("2026010100".to_owned(), 7)]
            );
        };
        fill(&Store::open(&dir, None, budgets).unwrap());
        assert_eq!(files(), 1);
        let key = StoreKey::generate().unwrap();
        {
            let store = Store::open(&dir, Some(&key), budgets).unwrap();
            assert!(store.is_sealed());
            chosen(&store);
            assert_eq!(store.usage()[Pool::Full as usize].entries, 0);
            assert_eq!(files(), 0, "nothing kept before the key is left");
            assert_eq!(kept_in(&dir.join(DATABASE)).unwrap(), Kept::Encrypted);
            store
                .put(&meta(Pool::Full, "!a:x", "$2", "mxc://x/2", 2), b"two", 2)
                .unwrap();
        }
        {
            let store = Store::open(&dir, Some(&key), budgets).unwrap();
            chosen(&store);
            assert_eq!(files(), 1, "kept with the same key");
        }
        // Stopped after the old database went and before the new one took
        // its place.
        std::fs::rename(dir.join(DATABASE), dir.join(NEXT_DATABASE)).unwrap();
        chosen(&Store::open(&dir, Some(&key), budgets).unwrap());
        // Stopped before the old one went.
        std::fs::write(dir.join(NEXT_DATABASE), b"half").unwrap();
        chosen(&Store::open(&dir, Some(&key), budgets).unwrap());
        assert!(!dir.join(NEXT_DATABASE).exists());
        // Another key, then none: nobody here can read what was kept.
        let other = StoreKey::generate().unwrap();
        for key in [Some(&other), None] {
            let store = Store::open(&dir, key, budgets).unwrap();
            assert_eq!(store.setting("settings").unwrap(), None);
            assert_eq!(files(), 0);
            fill(&store);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_smaller_scale_thumbnail_is_answered_by_a_larger_one() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let store = Store::open_for_tests(&dir, &key, Budgets::new(1000 * MB, 0)).unwrap();
        let mut m = meta(
            Pool::Thumb,
            "!r:example.org",
            "$e",
            "mxc://example.org/a",
            1,
        );
        m.format = Format::Thumbnail {
            crop: false,
            width: 600,
            height: 800,
        };
        store.put(&m, b"thumb", 1).unwrap();
        let ask = |crop, width, height| {
            store
                .has(
                    "@me:example.org",
                    "mxc://example.org/a",
                    &Format::Thumbnail {
                        crop,
                        width,
                        height,
                    },
                )
                .unwrap()
        };
        assert!(ask(false, 300, 400));
        assert!(ask(false, 600, 800));
        assert!(!ask(false, 601, 800));
        assert!(!ask(true, 300, 400), "a crop is another picture");
        assert!(
            !store
                .has("@me:example.org", "mxc://example.org/a", &Format::File)
                .unwrap()
        );
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn redactions_rooms_senders_and_accounts_delete_their_files() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let store = Store::open_for_tests(&dir, &key, Budgets::new(1000 * MB, 0)).unwrap();
        let mut n = 0;
        let mut put = |room: &str, event: &str, sender: &str| {
            n += 1;
            let mut m = meta(
                Pool::Full,
                room,
                event,
                &format!("mxc://example.org/{n}"),
                n,
            );
            m.sender = sender.into();
            store.put(&m, b"x", n).unwrap();
        };
        put("!a:x", "$1", "@b:x");
        put("!a:x", "$2", "@c:x");
        put("!b:x", "$3", "@b:x");
        put("!b:x", "$4", "@d:x");
        put("!c:x", "$5", "@d:x");
        let files = || std::fs::read_dir(dir.join("files")).unwrap().count();
        assert_eq!(files(), 5);
        assert_eq!(store.remove_event("@me:example.org", "$2").unwrap(), 1);
        assert_eq!(store.remove_room("@me:example.org", "!a:x").unwrap(), 1);
        assert_eq!(store.remove_sender("@me:example.org", "@b:x").unwrap(), 1);
        assert_eq!(files(), 2);
        assert_eq!(store.remove_account("@other:x").unwrap(), 0);
        assert_eq!(store.clear().unwrap(), 2);
        assert_eq!(files(), 0);
        assert_eq!(store.usage()[Pool::Full as usize], PoolUsage::default());
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A thumbnail made here of `mxc`'s file, for `event`, under
    /// `address`.
    fn made(room: &str, event: &str, sender: &str, address: &str) -> Meta {
        let mut m = meta(Pool::Generated, room, event, address, 1);
        m.sender = sender.into();
        m.format = Format::Thumbnail {
            crop: false,
            width: 600,
            height: 800,
        };
        m
    }

    #[test]
    fn what_is_made_of_a_file_goes_with_its_event_room_and_sender() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let store = Store::open_for_tests(&dir, &key, Budgets::new(1000 * MB, 0)).unwrap();
        let me = "@me:example.org";
        let put = |n: u64, room: &str, event: &str, sender: &str, body: &[u8]| {
            let mxc = format!("mxc://example.org/{n}");
            let mut file = meta(Pool::Full, room, event, &mxc, n);
            file.sender = sender.into();
            file.encrypted = true;
            assert_eq!(store.put(&file, b"sealed", n).unwrap(), Put::Stored);
            let thumbnail = made(room, event, sender, &format!("{mxc}#key{n}"));
            assert_eq!(
                store
                    .put_derived(&thumbnail, body, n, &mxc, &Format::File)
                    .unwrap(),
                Put::Stored
            );
        };
        // A thumbnail, and an empty one: no thumbnail can be made of it.
        put(1, "!a:x", "$1", "@b:x", b"thumbnail");
        put(2, "!b:x", "$2", "@c:x", b"");
        put(3, "!c:x", "$3", "@d:x", b"thumbnail");
        let kept = |n: u64| {
            store
                .has(
                    me,
                    &format!("mxc://example.org/{n}#key{n}"),
                    &made("", "", "", "").format,
                )
                .unwrap()
        };
        assert!(kept(1) && kept(2) && kept(3));
        let generated = || store.usage()[Pool::Generated as usize].entries;
        assert_eq!(generated(), 3);
        assert_eq!(store.remove_event(me, "$1").unwrap(), 2);
        assert!(!kept(1));
        assert_eq!(store.remove_room(me, "!b:x").unwrap(), 2);
        assert!(!kept(2));
        assert_eq!(store.remove_sender(me, "@d:x").unwrap(), 2);
        assert!(!kept(3));
        assert_eq!(generated(), 0);
        assert_eq!(std::fs::read_dir(dir.join("files")).unwrap().count(), 0);
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn nothing_is_made_of_a_file_no_longer_kept_for_its_event() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let store = Store::open_for_tests(&dir, &key, Budgets::new(1000 * MB, 0)).unwrap();
        let me = "@me:example.org";
        let mxc = "mxc://example.org/file";
        let file = meta(Pool::Full, "!a:x", "$1", mxc, 1);
        let thumbnail = made(
            "!a:x",
            "$1",
            "@them:example.org",
            "mxc://example.org/file#k",
        );
        // Not kept at all.
        assert_eq!(
            store
                .put_derived(&thumbnail, b"t", 1, mxc, &Format::File)
                .unwrap(),
            Put::Orphaned
        );
        // Kept, then deleted with its event while the thumbnail was made.
        store.put(&file, b"f", 1).unwrap();
        store.remove_event(me, "$1").unwrap();
        assert_eq!(
            store
                .put_derived(&thumbnail, b"t", 1, mxc, &Format::File)
                .unwrap(),
            Put::Orphaned
        );
        // Kept for another event: the same file posted again.
        store
            .put(&meta(Pool::Full, "!a:x", "$2", mxc, 2), b"f", 2)
            .unwrap();
        assert_eq!(
            store
                .put_derived(&thumbnail, b"t", 1, mxc, &Format::File)
                .unwrap(),
            Put::Orphaned
        );
        assert_eq!(store.usage()[Pool::Generated as usize].entries, 0);
        // Only the file is on disk.
        assert_eq!(std::fs::read_dir(dir.join("files")).unwrap().count(), 1);
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_pool_over_its_budget_is_cleaned_and_others_are_not_touched() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        // 20 MB of pictures: thumbnails 2 MB (at least 64 MB is more than
        // all, so capped), so set budgets by hand.
        let budgets = Budgets([1600, 0, 1600, 1600]);
        let store = Store::open_for_tests(&dir, &key, budgets).unwrap();
        for k in 0..10u64 {
            let mut m = meta(
                Pool::Video,
                "!v:x",
                &format!("$v{k}"),
                &format!("mxc://x/v{k}"),
                k,
            );
            m.format = Format::File;
            assert_eq!(store.put(&m, &[0u8; 100], k).unwrap(), Put::Stored);
        }
        // A video larger than a sixteenth of its pool is refused.
        let big = meta(Pool::Video, "!v:x", "$big", "mxc://x/big", 99);
        assert_eq!(store.put(&big, &[0u8; 101], 99).unwrap(), Put::TooLarge);
        for k in 0..20u64 {
            let m = meta(
                Pool::Full,
                "!p:x",
                &format!("$p{k}"),
                &format!("mxc://x/p{k}"),
                k,
            );
            store.put(&m, &[0u8; 100], k).unwrap();
        }
        let usage = store.usage();
        assert!(usage[Pool::Full as usize].bytes <= 1600);
        assert!(usage[Pool::Full as usize].entries < 20);
        assert_eq!(
            usage[Pool::Video as usize].entries,
            10,
            "videos never evict pictures, nor the reverse"
        );
        // The newest pictures are the ones kept.
        assert!(
            store
                .has("@me:example.org", "mxc://x/p19", &Format::File)
                .unwrap()
        );
        assert!(
            !store
                .has("@me:example.org", "mxc://x/p0", &Format::File)
                .unwrap()
        );
        // Lowering a budget cleans at once.
        store
            .set_budgets(Budgets([1600, 0, 1600, 500]), 100)
            .unwrap();
        assert!(store.usage()[Pool::Video as usize].bytes <= 500);
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_start_after_a_stop_mid_write_tidies_files_and_rows() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let budgets = Budgets::new(1000 * MB, 0);
        let store = Store::open_for_tests(&dir, &key, budgets).unwrap();
        store
            .put(&meta(Pool::Full, "!r:x", "$1", "mxc://x/1", 1), b"one", 1)
            .unwrap();
        store
            .put(&meta(Pool::Full, "!r:x", "$2", "mxc://x/2", 2), b"two", 2)
            .unwrap();
        drop(store);
        // A file without a row, a part file, and a row whose file is gone.
        std::fs::write(dir.join("files/0123"), b"stray").unwrap();
        std::fs::write(dir.join("files/4567.part"), b"half").unwrap();
        let first = std::fs::read_dir(dir.join("files"))
            .unwrap()
            .flatten()
            .find(|e| e.file_name().len() == 32)
            .unwrap();
        std::fs::remove_file(first.path()).unwrap();
        let store = Store::open_for_tests(&dir, &key, budgets).unwrap();
        assert_eq!(std::fs::read_dir(dir.join("files")).unwrap().count(), 1);
        assert_eq!(store.usage()[Pool::Full as usize].entries, 1);
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A file shorter than it was stored, as a power cut leaves one: with no
    /// store key nothing but its length tells it from the picture.
    #[test]
    fn a_file_cut_short_on_the_disk_is_neither_answered_nor_in_the_way() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let budgets = Budgets::new(1000 * MB, 0);
        for key in [None, Some(&key)] {
            let store = match key {
                None => Store::open(&dir, None, budgets).unwrap(),
                Some(key) => Store::open_for_tests(&dir, key, budgets).unwrap(),
            };
            store.clear().unwrap();
            let mxc = "mxc://example.org/cut";
            let m = meta(Pool::Full, "!r:x", "$1", mxc, 1);
            for left in [0, 40] {
                assert_eq!(store.put(&m, &[7; 100], 1).unwrap(), Put::Stored);
                let file = std::fs::read_dir(dir.join("files"))
                    .unwrap()
                    .flatten()
                    .next()
                    .unwrap();
                let whole = std::fs::read(file.path()).unwrap();
                std::fs::write(file.path(), &whole[..left]).unwrap();
                let got = store.get("@me:example.org", mxc, &Format::File, 2);
                assert!(matches!(got, Ok(None)), "{got:?}");
                // It can be stored again, and takes no room meanwhile.
                assert_eq!(store.usage()[Pool::Full as usize], PoolUsage::default());
                assert_eq!(std::fs::read_dir(dir.join("files")).unwrap().count(), 0);
            }
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Makes every write to the store's bookkeeping fail, as a full disk
    /// does.
    fn refuse_writes(store: &Store) {
        let inner = store.inner.lock().unwrap();
        for what in ["INSERT", "UPDATE"] {
            inner
                .db
                .execute_batch(&format!(
                    "CREATE TRIGGER no_{what} BEFORE {what} ON entry
                     BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;"
                ))
                .unwrap();
        }
    }

    #[test]
    fn on_a_full_disk_what_is_kept_is_still_answered() {
        let dir = dir();
        let store = Store::open(&dir, None, Budgets::new(1000 * MB, 0)).unwrap();
        let mxc = "mxc://example.org/kept";
        let m = meta(Pool::Full, "!r:x", "$1", mxc, 1);
        store.put(&m, b"picture", 1).unwrap();
        refuse_writes(&store);
        let got = store
            .get("@me:example.org", mxc, &Format::File, 2)
            .unwrap()
            .expect("the picture kept");
        assert_eq!(&got.body[..], b"picture");
        let other = meta(Pool::Full, "!r:x", "$2", "mxc://example.org/other", 1);
        assert!(store.put(&other, b"picture", 3).is_err());
        assert_eq!(std::fs::read_dir(dir.join("files")).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_that_could_not_be_written_whole_leaves_nothing() {
        let dir = dir();
        // Something in its place, so that its last step fails.
        std::fs::create_dir_all(dir.join("name/taken")).unwrap();
        assert!(write_whole(&dir, "name", b"bytes").is_err());
        let left: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(left, ["name"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The first start stopped, or the disk filled up, between two tables.
    #[test]
    fn a_first_start_cut_short_is_finished_by_the_next() {
        let dir = dir();
        std::fs::create_dir_all(&dir).unwrap();
        let db = Connection::open(dir.join(DATABASE)).unwrap();
        set_up(&db).unwrap();
        db.execute_batch(
            "DROP TABLE slot_account; DROP TABLE setting; DROP INDEX entry_sender;
             PRAGMA user_version = 0;",
        )
        .unwrap();
        drop(db);
        let store = Store::open(&dir, None, Budgets::new(1000 * MB, 0)).unwrap();
        store.set_setting("settings", "kept").unwrap();
        store.note_slot("slot", "@me:example.org").unwrap();
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// What is kept is only copies: a database that cannot be read any more
    /// is begun anew, and keeps neither the pre-fetch nor a server from
    /// starting.
    #[test]
    fn a_damaged_database_is_begun_anew() {
        use std::io::{Seek, SeekFrom, Write};
        let key = StoreKey::generate().unwrap();
        let budgets = Budgets::new(1000 * MB, 0);
        for key in [None, cfg!(feature = "sqlcipher").then_some(&key)] {
            let dir = dir();
            let open = || Store::open(&dir, key, budgets);
            let spoil = |from: u64, bytes: usize| {
                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .open(dir.join(DATABASE))
                    .unwrap();
                file.seek(SeekFrom::Start(from)).unwrap();
                file.write_all(&vec![0xff; bytes]).unwrap();
            };
            let fill = |store: &Store| {
                for n in 0..200 {
                    let mxc = format!("mxc://example.org/{n}");
                    let event = format!("${n}");
                    let m = meta(Pool::Full, "!r:x", &event, &mxc, n);
                    store.put(&m, b"picture", n).unwrap();
                }
            };
            fill(&open().unwrap());
            let path = dir.join(DATABASE);
            let length = std::fs::metadata(&path).unwrap().len();
            // Its rows, then its end, then its schema.
            spoil(8192, length as usize - 8192);
            let store = open().expect("begun anew");
            assert_eq!(store.usage()[Pool::Full as usize].entries, 0);
            fill(&store);
            drop(store);
            let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
            file.set_len(4096).unwrap();
            drop(file);
            fill(&open().expect("begun anew"));
            spoil(100, 3996);
            fill(&open().expect("begun anew"));
            // One that is whole is kept.
            assert_eq!(open().unwrap().usage()[Pool::Full as usize].entries, 200);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    /// What the user chose stays when the damage is elsewhere. Settings that
    /// say to fetch do not come without the rooms' choices, which may say
    /// not to.
    #[test]
    fn choices_outlive_a_damaged_database_where_they_can_be_read() {
        use std::io::{Seek, SeekFrom, Write};
        let key = StoreKey::generate().unwrap();
        let budgets = Budgets::new(1000 * MB, 0);
        let choice = ["@me:example.org", "!r:x", "never"].map(str::to_owned);
        let key = cfg!(feature = "sqlcipher").then_some(&key);
        // Without a key, with one, and at the start that first has one.
        for (before, key) in [(None, None), (key, key), (None, key)] {
            for (spoiled, setting, chosen) in [
                (["entry", "entry_pool"], true, true),
                (["setting", "usage"], false, true),
                (["sqlite_autoindex_setting_1", "entry_sender"], false, true),
                (["room_choice", "slot_account"], false, false),
                (["entry", "sqlite_autoindex_room_choice_1"], false, false),
            ] {
                let carried = before.is_none() && key.is_some();
                if carried && spoiled.iter().any(|name| name.contains("autoindex")) {
                    continue; // Not read then.
                }
                let dir = dir();
                let store = Store::open(&dir, before, budgets).unwrap();
                let m = meta(Pool::Full, "!r:x", "$1", "mxc://x/1", 1);
                store.put(&m, b"picture", 1).unwrap();
                store.set_setting("settings", "fetch").unwrap();
                store
                    .set_room_choice(&choice[0], &choice[1], Some(&choice[2]))
                    .unwrap();
                store.note_slot("slot", &choice[0]).unwrap();
                store.add_usage("2026-12-10T10", 5, "2026-11").unwrap();
                let pages = spoiled.map(|name| {
                    let inner = store.inner.lock().unwrap();
                    let page: u64 = inner
                        .db
                        .query_row(
                            "SELECT rootpage FROM sqlite_master WHERE name = ?1",
                            [name],
                            |r| r.get::<_, i64>(0).map(|page| page as u64),
                        )
                        .unwrap();
                    page
                });
                drop(store);
                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .open(dir.join(DATABASE))
                    .unwrap();
                for page in pages {
                    file.seek(SeekFrom::Start((page - 1) * 4096)).unwrap();
                    file.write_all(&[0xff; 4096]).unwrap();
                }
                drop(file);
                // Twice: what is taken over is there to stay.
                for _ in 0..2 {
                    let store = Store::open(&dir, key, budgets).unwrap();
                    let kept = store.setting("settings").unwrap();
                    assert_eq!(kept.is_some(), setting, "{spoiled:?}");
                    let rooms = store.room_choices().unwrap();
                    assert_eq!(rooms.len(), usize::from(chosen), "{spoiled:?}");
                    assert_eq!(store.usage()[Pool::Full as usize].entries, 0);
                }
                std::fs::remove_dir_all(&dir).unwrap();
            }
        }
    }

    #[test]
    fn usage_settings_and_room_choices_are_kept() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let store = Store::open_for_tests(&dir, &key, Budgets::new(1000 * MB, 0)).unwrap();
        store
            .add_usage("2026-12-10T10", 5, "2026-11-01T00")
            .unwrap();
        store
            .add_usage("2026-12-10T10", 7, "2026-11-01T00")
            .unwrap();
        store
            .add_usage("2026-10-01T00", 1, "2026-09-01T00")
            .unwrap();
        store
            .add_usage("2026-12-10T11", 1, "2026-11-01T00")
            .unwrap();
        let mut hours = store.usage_by_hour().unwrap();
        hours.sort();
        assert_eq!(
            hours,
            vec![("2026-12-10T10".into(), 12), ("2026-12-10T11".into(), 1)]
        );
        store.set_setting("settings", "{}").unwrap();
        store.set_setting("settings", "{\"enabled\":true}").unwrap();
        assert_eq!(
            store.setting("settings").unwrap().as_deref(),
            Some("{\"enabled\":true}")
        );
        store
            .set_room_choice("@a:x", "!r:x", Some("always"))
            .unwrap();
        store
            .set_room_choice("@a:x", "!r:x", Some("never"))
            .unwrap();
        store
            .set_room_choice("@a:x", "!s:x", Some("always"))
            .unwrap();
        store.set_room_choice("@a:x", "!s:x", None).unwrap();
        assert_eq!(
            store.room_choices().unwrap(),
            vec![("@a:x".into(), "!r:x".into(), "never".into())]
        );
        // Deleting a slot's stores deletes what was kept for its account.
        let mut m = meta(Pool::Full, "!r:x", "$1", "mxc://x/1", 1);
        m.account = "@a:x".into();
        store.put(&m, b"x", 1).unwrap();
        store.note_slot("slot-1", "@a:x").unwrap();
        store.forget_slot("slot-2").unwrap();
        assert!(store.has("@a:x", "mxc://x/1", &Format::File).unwrap());
        store.forget_slot("slot-1").unwrap();
        assert!(!store.has("@a:x", "mxc://x/1", &Format::File).unwrap());
        assert!(store.room_choices().unwrap().is_empty());
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn budgets_split_the_picture_storage() {
        let b = Budgets::new(2048 * MB, 2048 * MB);
        assert_eq!(b.of(Pool::Thumb), 2048 * MB / 10);
        assert_eq!(b.of(Pool::Generated), 2048 * MB / 20);
        assert_eq!(
            b.of(Pool::Thumb) + b.of(Pool::Generated) + b.of(Pool::Full),
            2048 * MB
        );
        assert_eq!(b.of(Pool::Video), 2048 * MB);
        let small = Budgets::new(50 * MB, 0);
        assert_eq!(small.of(Pool::Thumb), 50 * MB);
        assert_eq!(small.of(Pool::Full), 0);
    }

    /// SQLite that is not SQLCipher refuses the key rather than keep the
    /// bookkeeping in the clear.
    #[test]
    fn a_build_that_cannot_encrypt_refuses_to_open() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let opened = Store::open(&dir, Some(&key), Budgets::new(1000 * MB, 0));
        if cfg!(feature = "sqlcipher") {
            assert!(opened.is_ok());
        } else {
            assert!(opened.as_ref().err().unwrap().contains("cannot encrypt"));
        }
        drop(opened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_explicit_thumbnail_in_thumb_pool_answers_scale_requests() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let store = Store::open_for_tests(&dir, &key, Budgets::new(1000 * MB, 0)).unwrap();
        let explicit = meta(Pool::Thumb, "!r:x", "$1", "mxc://x/explicit-thumb", 1);
        store.put(&explicit, b"thumb-bytes", 1).unwrap();
        let full_only = meta(Pool::Full, "!r:x", "$2", "mxc://x/full-only", 2);
        store.put(&full_only, b"full-bytes", 2).unwrap();

        let gallery = Format::Thumbnail {
            crop: false,
            width: 192,
            height: 192,
        };
        let got = store
            .get("@me:example.org", "mxc://x/explicit-thumb", &gallery, 3)
            .unwrap()
            .expect("explicit thumbnail in Pool::Thumb answers scale request");
        assert_eq!(got.body.as_slice(), b"thumb-bytes");
        assert!(
            store
                .get("@me:example.org", "mxc://x/full-only", &gallery, 4)
                .unwrap()
                .is_none(),
            "Pool::Full originals must not be served for scale thumbnail requests"
        );
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
