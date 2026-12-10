//! Where pre-fetched media is kept: one SQLite database for the
//! bookkeeping, encrypted with SQLCipher under the store key, and one folder
//! of files named by random IDs, each sealed under the store key's media
//! key. No media ID, room or event ever names a file. One store per host:
//! the user's limits cover every account, and each row names its account.
//!
//! Every call is synchronous and short; callers run them off the async
//! threads (`tokio::task::spawn_blocking`).

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

use rusqlite::{Connection, OptionalExtension, params};

use super::evict::{self, Item};
use crate::store_key::StoreKey;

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
    /// Matrix key (decrypted when served).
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
}

/// How much one pool holds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PoolUsage {
    pub bytes: u64,
    pub entries: u64,
}

pub struct Store {
    files: PathBuf,
    key: StoreKey,
    inner: Mutex<Inner>,
}

struct Inner {
    db: Connection,
    budgets: Budgets,
    /// What each pool holds, kept here rather than summed at every write.
    usage: [PoolUsage; 4],
}

const SCHEMA: i64 = 2;

impl Store {
    /// Opens the store in `dir`, creating it. The database is encrypted
    /// with the store key; a build whose SQLite cannot encrypt refuses,
    /// rather than keep the bookkeeping in the clear.
    pub fn open(dir: &Path, key: &StoreKey, budgets: Budgets) -> Result<Self, String> {
        Self::open_with(dir, key, budgets, Some(&key.prefetch_db()))
    }

    /// The store with its database in the clear and its files still
    /// sealed: for tests, where SQLite is not built as SQLCipher.
    #[cfg(any(test, feature = "test-hooks"))]
    pub fn open_for_tests(dir: &Path, key: &StoreKey, budgets: Budgets) -> Result<Self, String> {
        Self::open_with(dir, key, budgets, None)
    }

    fn open_with(
        dir: &Path,
        key: &StoreKey,
        budgets: Budgets,
        db_key: Option<&[u8; 32]>,
    ) -> Result<Self, String> {
        let files = dir.join("files");
        std::fs::create_dir_all(&files).map_err(|e| format!("making the media cache: {e}"))?;
        let db = Connection::open(dir.join("prefetch.sqlite3"))
            .map_err(|e| format!("opening the media cache: {e}"))?;
        if let Some(db_key) = db_key {
            apply_key(&db, db_key)?;
        }
        set_up(&db).map_err(|e| format!("opening the media cache: {e}"))?;
        let store = Self {
            files,
            key: key.clone(),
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
        let sealed = self.key.seal_media(&name, body)?;
        let path = self.files.join(&name);
        let part = self.files.join(format!("{name}.part"));
        std::fs::write(&part, &sealed).map_err(|e| format!("writing to the media cache: {e}"))?;
        drop(sealed);
        std::fs::rename(&part, &path).map_err(|e| format!("writing to the media cache: {e}"))?;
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
            if let Some((id, ..)) = &found {
                inner
                    .db
                    .execute(
                        "UPDATE entry SET last_access = ?1 WHERE id = ?2",
                        params![now as i64, id],
                    )
                    .map_err(sql)?;
            }
            found
        };
        let Some((_, file, encrypted)) = found else {
            return Ok(None);
        };
        let sealed = match std::fs::read(self.files.join(&file)) {
            Ok(sealed) => sealed,
            // Evicted between the lookup and the read.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("reading the media cache: {error}")),
        };
        let body = self.key.open_media(&file, &sealed)?;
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

fn find(
    db: &Connection,
    account: &str,
    mxc: &str,
    format: &Format,
) -> Result<Option<(i64, String, bool)>, String> {
    let (method, width, height) = format.columns();
    let row = |r: &rusqlite::Row<'_>| Ok((r.get(0)?, r.get(1)?, r.get(2)?));
    match method {
        Some("scale") => db
            .query_row(
                "SELECT id, file, encrypted FROM entry
                 WHERE account = ?1 AND mxc = ?2 AND method = 'scale'
                   AND width >= ?3 AND height >= ?4
                 ORDER BY width * height LIMIT 1",
                params![account, mxc, width, height],
                row,
            )
            .optional()
            .map_err(sql),
        _ => db
            .query_row(
                "SELECT id, file, encrypted FROM entry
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

fn set_up(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version > SCHEMA {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
            Some("the media cache was made by a newer version of the app".to_owned()),
        ));
    }
    if version < 1 {
        db.execute_batch(
            "CREATE TABLE entry (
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
             CREATE INDEX entry_media ON entry (account, mxc);
             CREATE INDEX entry_event ON entry (account, event_id);
             CREATE INDEX entry_room ON entry (account, room_id);
             CREATE INDEX entry_sender ON entry (account, sender);
             CREATE INDEX entry_pool ON entry (pool);
             CREATE TABLE usage (hour TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
             CREATE TABLE setting (name TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE room_choice (
               account TEXT NOT NULL,
               room_id TEXT NOT NULL,
               choice TEXT NOT NULL,
               PRIMARY KEY (account, room_id)
             );
             PRAGMA user_version = 1;",
        )?;
    }
    if version < 2 {
        db.execute_batch(
            "CREATE TABLE slot_account (slot TEXT PRIMARY KEY, account TEXT NOT NULL);
             PRAGMA user_version = 2;",
        )?;
    }
    Ok(())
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

fn random_name() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn sql(error: rusqlite::Error) -> String {
    format!("the media cache: {error}")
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
        std::fs::remove_dir_all(&dir).unwrap();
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
        let opened = Store::open(&dir, &key, Budgets::new(1000 * MB, 0));
        if cfg!(feature = "sqlcipher") {
            assert!(opened.is_ok());
        } else {
            assert!(opened.err().unwrap().contains("cannot encrypt"));
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
