//! The index on SQLite.
//!
//! One table holds the messages, with what a search filters on in columns
//! of their own and a full-text table beside it. Reactions, edits and
//! redactions are kept apart, so that whatever order the events arrive in
//! (a room's history is fetched backwards, edits before what they edit) the
//! index ends up the same: a message shows its latest edit by its sender, a
//! redacted event is gone and stays gone.
//!
//! The rest is bookkeeping for fetching history: which rooms are picked,
//! where the walk back through each got to, which stretches a sync skipped,
//! and the events that wait for their keys.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use dirac_protocol::{
    Json,
    search::{
        EmojiAlias, EmojiParams, HasKind, HistoryState, IndexGap, IndexProgress, IndexState,
        IndexedRoom, MessageParams, ReactionCount, SearchFilter, SearchHit, SearchMatchDebug,
        SearchOrder, SearchPage, SearchParams, SuggestKind,
    },
};
use rusqlite::{
    Connection, OptionalExtension, Transaction, params, params_from_iter, types::Value,
};
use serde_json::json;

use crate::{
    model::{
        Body, Change, Choice, Edit, Head, Job, LastActive, Message, MessageKind, Op, Progress,
        REFUSALS_BEFORE_RESTART, Reaction, Reply, Sealed,
    },
    text,
};

pub use rusqlite::Error;

pub type Result<T> = std::result::Result<T, Error>;

/// The version of the schema this code writes.
const SCHEMA: i64 = 9;
/// Set once the rooms not picked were read again for what syncs skipped
/// (`Index::read_live_gaps_again`).
const LIVE_GAPS_READ: &str = "live_gaps_read";
/// How often a checkpoint that is kept busy is tried (`Index::scrub`).
const CHECKPOINT_TRIES: u64 = 50;
/// From how many messages, at least, a deleted room's words leave the word
/// index by one rewrite of it rather than one by one: each delete under FTS5
/// secure-delete rewrites the pages of every word the message has, which
/// for common words in a large index is about a millisecond a message.
#[cfg(not(test))]
const BULK_FORGET: usize = 1_000;
#[cfg(test)]
const BULK_FORGET: usize = 100;
/// How long a sealed event waits for its key at most: milliseconds.
const SEALED_MAX_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// How many sealed events wait at most; beyond that the oldest go.
const SEALED_MAX: i64 = 100_000;

/// The most results a page has.
const PAGE_MAX: u32 = 100;
/// The most reactions a result lists besides those searched for.
const TOP_REACTIONS: usize = 3;

const SCHEMA_SQL: &str = "
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE rooms (
    room_id TEXT PRIMARY KEY,
    picked INTEGER NOT NULL DEFAULT 0,
    -- The walk back through the history: 0 not begun, 1 under way, 2 done.
    back_state INTEGER NOT NULL DEFAULT 0,
    back_token TEXT,
    head_event TEXT,
    head_ts INTEGER,
    messages INTEGER NOT NULL DEFAULT 0,
    oldest INTEGER,
    newest INTEGER,
    failures INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    -- When the room last had a page fetched, to take turns.
    turn INTEGER NOT NULL DEFAULT 0,
    -- Messages let go unread: they waited too long for their keys.
    missing INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE TABLE messages (
    -- In the order of the timestamps (see `message_id`), which is the order
    -- the word index lists its hits in: newest first or oldest first reads
    -- one page of hits, not all of them.
    id INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    room_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    ts INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    kind INTEGER NOT NULL,
    msgtype TEXT,
    thread_root TEXT,
    reply_to TEXT,
    -- The body shown and searched (the latest edit's, where edited).
    content TEXT NOT NULL,
    text TEXT NOT NULL,
    mentions_me INTEGER NOT NULL,
    mentions_room INTEGER NOT NULL,
    has_url INTEGER NOT NULL,
    edited_by TEXT,
    edited_ts INTEGER,
    -- The original body, JSON, once edited.
    original TEXT,
    -- Whether it came encrypted; NULL where that is not known.
    came_encrypted INTEGER
);
CREATE INDEX messages_room_ts ON messages (room_id, ts);
-- What a word search reads of each hit before it knows the hit is wanted.
CREATE INDEX messages_hits ON messages (id, room_id);
CREATE INDEX messages_room_sender ON messages (room_id, sender, ts);
CREATE INDEX messages_mentions_me ON messages (room_id, ts) WHERE mentions_me = 1;
CREATE TABLE mentions (
    message INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (message, user_id)
) WITHOUT ROWID;
CREATE INDEX mentions_user ON mentions (user_id);
CREATE TABLE domains (
    message INTEGER NOT NULL,
    domain TEXT NOT NULL,
    PRIMARY KEY (message, domain)
) WITHOUT ROWID;
CREATE INDEX domains_domain ON domains (domain);
CREATE TABLE reactions (
    event_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    target TEXT NOT NULL,
    sender TEXT NOT NULL,
    ts INTEGER NOT NULL,
    key TEXT NOT NULL,
    shortcode TEXT
) WITHOUT ROWID;
CREATE INDEX reactions_target ON reactions (target, key);
CREATE INDEX reactions_room_sender ON reactions (room_id, sender, ts);
CREATE TABLE emoji (
    key TEXT NOT NULL,
    shortcode_lc TEXT NOT NULL,
    shortcode TEXT NOT NULL,
    uses INTEGER NOT NULL,
    latest INTEGER NOT NULL,
    PRIMARY KEY (key, shortcode_lc)
) WITHOUT ROWID;
CREATE TABLE edits (
    event_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    target TEXT NOT NULL,
    sender TEXT NOT NULL,
    ts INTEGER NOT NULL,
    body TEXT NOT NULL,
    -- Whether it came encrypted; NULL where that is not known.
    came_encrypted INTEGER
) WITHOUT ROWID;
CREATE INDEX edits_target ON edits (target);
CREATE TABLE redacted (
    room_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    PRIMARY KEY (room_id, event_id)
) WITHOUT ROWID;
CREATE TABLE sealed (
    event_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    raw TEXT NOT NULL,
    tried INTEGER NOT NULL DEFAULT 0,
    tries INTEGER NOT NULL DEFAULT 0,
    stored INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX sealed_session ON sealed (session_id);
CREATE INDEX sealed_tried ON sealed (tried);
CREATE TABLE gaps (
    id INTEGER PRIMARY KEY,
    room_id TEXT NOT NULL,
    token TEXT,
    stop_event TEXT NOT NULL,
    stop_ts INTEGER NOT NULL
);
CREATE INDEX gaps_room ON gaps (room_id);
";

/// Rooms the account left: they take no changes but redactions until a sync
/// says the account is in them again. `forgotten` marks one the account
/// forgot: 1 while the homeserver has not confirmed the forget, which is
/// tried again from it, 2 once it did. A forgotten room is opened again
/// only by the account's own join (`Op::Reopen`), never by a sync.
const CLOSED_SQL: &str = "CREATE TABLE closed (room_id TEXT PRIMARY KEY, \
     forgotten INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;";
/// The key in `invalidated` of the latest repair of the whole index
/// (`Op::Repair`): never a room ID, which starts with `!`.
const REPAIRED: &str = "*";
/// The latest invalidation of each room applied (`Op::Invalidate`).
const INVALIDATED_SQL: &str = "CREATE TABLE invalidated (room_id TEXT PRIMARY KEY, \
     source TEXT NOT NULL, seq INTEGER NOT NULL) WITHOUT ROWID;";
/// The latest cut (`Op::Cuts`) of each room left, forgotten or deleted.
const CUTS_SQL: &str =
    "CREATE TABLE cuts (room_id TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID;";

/// How the database keeps its journal: write-ahead where the file system
/// allows it (not in a browser's private file system).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Journal {
    Wal,
    Truncate,
}

/// The index of one account.
pub struct Index {
    conn: Connection,
    /// Requests since the sealed events were last pruned (`PRUNE_EVERY`).
    since_pruned: u32,
    /// The choice to index (`Op::Choice`) when this index was opened: what
    /// the sync brought before the backend knew the choice was read under
    /// it, unless it changed since.
    opened_choice: u64,
    /// Whether bulk history backfill wrote pages since the last memory shrink.
    backfill_dirty: bool,
}

/// How many requests go by between two prunings of the sealed events, which
/// happen whatever the requests are: keys may never come.
const PRUNE_EVERY: u32 = 1000;

fn now_ms() -> String {
    "CAST(unixepoch('subsec') * 1000 AS INTEGER)".to_owned()
}

fn kind_code(kind: MessageKind) -> i64 {
    match kind {
        MessageKind::Message => 0,
        MessageKind::Sticker => 1,
        MessageKind::Poll => 2,
    }
}

fn to_json<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(value).expect("plain data serializes")
}

/// `LIKE` pattern for text anywhere in a value.
fn contains_pattern(query: &str) -> String {
    let mut pattern = String::from("%");
    for c in query.chars() {
        if matches!(c, '%' | '_' | '\\') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('%');
    pattern
}

fn placeholders(n: usize) -> String {
    vec!["?"; n].join(",")
}

impl Index {
    /// Opens the index at `path`, creating it.
    pub fn open(path: &Path, journal: Journal) -> Result<Self> {
        Self::open_keyed(path, journal, None)
    }

    /// Opens the index at `path`, creating it, encrypted with `key` when
    /// there is one: SQLCipher's raw key, used as it is. A file made with
    /// another key, or without one, does not open (`crate::UNREADABLE`).
    /// Fails if this build's SQLite cannot encrypt, rather than keep the
    /// index in the clear.
    pub fn open_keyed(path: &Path, journal: Journal, key: Option<&[u8; 32]>) -> Result<Self> {
        let conn = Connection::open(path).map_err(unreadable)?;
        if let Some(key) = key {
            apply_key(&conn, key)?;
        }
        Self::setup(conn, journal)
    }

    /// An index that lives in memory only, for tests.
    pub fn in_memory() -> Result<Self> {
        Self::setup(Connection::open_in_memory()?, Journal::Truncate)
    }

    /// Opens the index on a connection already made (the web host opens
    /// its own, in its own file system).
    pub fn setup(conn: Connection, journal: Journal) -> Result<Self> {
        Self::set_up(conn, journal).map_err(unreadable)
    }

    fn set_up(conn: Connection, journal: Journal) -> Result<Self> {
        // Before anything is set that the file keeps, as its journal mode.
        refuse_newer(&conn)?;
        conn.pragma_update(None, "auto_vacuum", "INCREMENTAL")?;
        let mode = match journal {
            Journal::Wal => "WAL",
            Journal::Truncate => "TRUNCATE",
        };
        // The answer is the mode in effect, which is not always the one
        // asked for: an in-memory database keeps its own.
        let _: String =
            conn.query_row(&format!("PRAGMA journal_mode = {mode}"), [], |r| r.get(0))?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        #[cfg(target_os = "android")]
        const CACHE_SIZE_KIB: i64 = -512;
        #[cfg(not(target_os = "android"))]
        const CACHE_SIZE_KIB: i64 = -1024;
        conn.pragma_update(None, "cache_size", CACHE_SIZE_KIB)?;
        conn.pragma_update(None, "foreign_keys", "OFF")?;
        // What is deleted is overwritten, not just let go (see `scrub`).
        conn.pragma_update(None, "secure_delete", "ON")?;
        let mut index = Self {
            conn,
            since_pruned: 0,
            opened_choice: 0,
            backfill_dirty: false,
        };
        index.migrate()?;
        index.read_live_gaps_again()?;
        index.opened_choice = index.meta_number(CHOICE)?;
        // Words of a deleted message leave the word index at once, instead
        // of at its next merge. The setting is kept in the table.
        index.conn.execute(
            "INSERT INTO fts (fts, rank) VALUES ('secure-delete', 1)",
            [],
        )?;
        // Deleted text an earlier run could not write out of the files is,
        // now; if it still cannot be, the next removal tries again.
        let _ = index.finish_removal(false);
        let _ = index.prune_sealed();
        Ok(index)
    }

    /// Once per index: before, a room not picked took only what each sync
    /// brought of it, and where a sync skipped part of it (several messages
    /// between two syncs) only the newest went in. Each such room is read
    /// again, from its newest event back to when this device was made. A
    /// mark in `meta` rather than a schema version: an older build opening
    /// the index after this one hands such a stretch to no one, and goes on.
    fn read_live_gaps_again(&mut self) -> Result<()> {
        if self.meta_number(LIVE_GAPS_READ)? > 0 {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        let rooms: Vec<String> = tx
            .prepare(
                "SELECT room_id FROM rooms WHERE picked = 0 AND messages > 0 \
                 AND room_id NOT IN (SELECT room_id FROM closed)",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_>>()?;
        // Back to when this device was made, whatever head the room has: a
        // room picked once and let go has one from long ago.
        for room in &rooms {
            tx.execute(
                "INSERT INTO gaps (room_id, token, stop_event, stop_ts) \
                 SELECT ?1, NULL, '', 0 WHERE NOT EXISTS (SELECT 1 FROM gaps \
                 WHERE room_id = ?1 AND token IS NULL AND stop_event = '')",
                [room],
            )?;
        }
        set_meta_in(&tx, LIVE_GAPS_READ, "1")?;
        tx.commit()
    }

    fn migrate(&mut self) -> Result<()> {
        let version: i64 = self
            .conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == SCHEMA {
            return Ok(());
        }
        refuse_newer(&self.conn)?;
        // Since 7, the forget not confirmed yet, and the invalidations
        // applied, are new; since 8, whether an event came encrypted, which
        // is not known of what the index has already: the rest stays as it
        // is.
        if version == 7 || version == 8 {
            let tx = self.conn.transaction()?;
            if version == 7 {
                add_invalidations(&tx)?;
            }
            tx.execute_batch(
                "ALTER TABLE messages ADD COLUMN came_encrypted INTEGER; \
                 ALTER TABLE edits ADD COLUMN came_encrypted INTEGER;",
            )?;
            tx.pragma_update(None, "user_version", SCHEMA)?;
            return tx.commit();
        }
        // The word index keeps no text, and is told a message's words when
        // it is deleted, so that they leave it at once (`unindex`).
        let fts = format!(
            "CREATE VIRTUAL TABLE fts USING fts5(text, content='', tokenize='{}');",
            text::TOKENIZER
        );
        let tx = self.conn.transaction()?;
        // An earlier schema was only ever written by development builds: no
        // release carried one. It is deleted and made again, keeping whose
        // it is, the account's choice and the rooms picked, whose history
        // is fetched again.
        let mut kept: Vec<(String, String)> = Vec::new();
        let mut picks: Vec<String> = Vec::new();
        if version > 0 {
            kept = tx
                .prepare("SELECT key, value FROM meta WHERE key IN ('owner', 'enabled')")?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_>>()?;
            picks = tx
                .prepare("SELECT room_id FROM rooms WHERE picked = 1")?
                .query_map([], |r| r.get(0))?
                .collect::<Result<_>>()?;
            let tables: Vec<String> = tx
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'table' \
                     AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'fts_%'",
                )?
                .query_map([], |r| r.get(0))?
                .collect::<Result<_>>()?;
            for table in tables {
                tx.execute_batch(&format!("DROP TABLE IF EXISTS \"{table}\""))?;
            }
        }
        tx.execute_batch(SCHEMA_SQL)?;
        tx.execute_batch(&fts)?;
        tx.execute_batch(CLOSED_SQL)?;
        tx.execute_batch(CUTS_SQL)?;
        tx.execute_batch(INVALIDATED_SQL)?;
        for (key, value) in &kept {
            tx.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)",
                params![key, value],
            )?;
        }
        for room in &picks {
            ensure_room(&tx, room)?;
            tx.execute("UPDATE rooms SET picked = 1 WHERE room_id = ?1", [room])?;
        }
        tx.pragma_update(None, "user_version", SCHEMA)?;
        tx.commit()?;
        if version > 0 {
            // The old file's pages are written anew, without what they held.
            self.conn.execute_batch("VACUUM")?;
            self.scrub()?;
        }
        Ok(())
    }

    /// Answers one request.
    pub fn handle(&mut self, op: Op) -> Result<Reply> {
        self.since_pruned += 1;
        if self.since_pruned >= PRUNE_EVERY {
            self.since_pruned = 0;
            // Tried again at the next round if it fails.
            let _ = self.prune_sealed();
        }
        Ok(match op {
            Op::Claim { owner } => Reply::Owned(self.claim(&owner)?),
            Op::Rebind { previous, owner } => Reply::Owned(self.rebind(&previous, &owner)?),
            Op::State => Reply::State(self.state()?),
            Op::SetEnabled(enabled) => {
                let changes = !self.settled()? || self.enabled()? != enabled;
                let tx = self.conn.transaction()?;
                set_meta_in(&tx, "enabled", if enabled { "1" } else { "0" })?;
                if changes {
                    let next = next_in(&tx, CHOICE)?;
                    set_meta_in(&tx, CHOICE, &next.to_string())?;
                }
                tx.commit()?;
                if !enabled {
                    self.next_epoch()?;
                }
                Reply::Done
            }
            Op::SetDefault(enabled) => {
                if !self.settled()? {
                    let tx = self.conn.transaction()?;
                    set_meta_in(&tx, "enabled", if enabled { "1" } else { "0" })?;
                    let next = next_in(&tx, CHOICE)?;
                    set_meta_in(&tx, CHOICE, &next.to_string())?;
                    tx.commit()?;
                }
                Reply::Done
            }
            Op::Choice => Reply::Count(self.meta_number(CHOICE)?),
            Op::Forgotten => {
                let mut stmt = self
                    .conn
                    .prepare("SELECT room_id FROM closed WHERE forgotten = 1 ORDER BY room_id")?;
                let rooms = stmt.query_map([], |r| r.get(0))?.collect::<Result<_>>()?;
                Reply::Rooms(rooms)
            }
            Op::ForgetSent { room_id } => {
                self.conn.execute(
                    "UPDATE closed SET forgotten = 2 WHERE room_id = ?1 AND forgotten = 1",
                    [room_id],
                )?;
                Reply::Done
            }
            Op::Invalidate {
                room_id,
                source,
                seq,
            } => Reply::Count(self.invalidate(&room_id, &source, seq)?),
            Op::Repair { source, seq } => Reply::Count(self.repair(&source, seq)?),
            Op::Apply {
                changes,
                heads,
                progress,
                joined,
                seen,
                choice,
            } => {
                if progress.is_some() {
                    self.backfill_dirty = true;
                }
                self.apply_in(&changes, &heads, progress.as_ref(), &joined, seen, choice)?;
                Reply::Done
            }
            Op::Remove { changes } => {
                self.remove_in(&changes)?;
                Reply::Done
            }
            Op::Leave { room_id, forget } => {
                let cut = self.leave(&room_id, forget)?;
                if let Some(cut) = cut {
                    Reply::Count(cut)
                } else {
                    // A departure takes its place in the sync's order: a
                    // later sync that has the account in the room again
                    // opens it again, however long it waited.
                    Reply::Count(self.meta_number("cut_seq")?)
                }
            }
            Op::Cuts => Reply::Count(self.meta_number("cut_seq")?),
            Op::Closed => {
                let mut stmt = self
                    .conn
                    .prepare("SELECT room_id FROM closed ORDER BY room_id")?;
                let rooms = stmt.query_map([], |r| r.get(0))?.collect::<Result<_>>()?;
                Reply::Rooms(rooms)
            }
            Op::Redacted { room_id, event_ids } => {
                let mut stmt = self.conn.prepare_cached(
                    "SELECT EXISTS (SELECT 1 FROM redacted WHERE event_id = ?1 AND room_id = ?2)",
                )?;
                let mut redacted = Vec::new();
                for event_id in event_ids {
                    if stmt.query_row([&event_id, &room_id], |r| r.get::<_, bool>(0))? {
                        redacted.push(event_id);
                    }
                }
                Reply::Strings(redacted)
            }
            Op::Invalidated { room_id } => Reply::Count(self.conn.query_row(
                "SELECT COUNT(*) FROM invalidated WHERE room_id IN (?1, ?2)",
                [room_id.as_str(), REPAIRED],
                |r| r.get::<_, i64>(0),
            )? as u64),
            Op::Reopen { room_id } => Reply::Count(self.reopen(&room_id)?),
            Op::Picked => Reply::Rooms(self.picked()?),
            Op::Pick { room_id, picked } => {
                self.pick(&room_id, picked)?;
                Reply::Done
            }
            Op::Forget { room_id } => Reply::Count(self.forget(&room_id, false)?),
            Op::Reset { keep_picks } => Reply::Count(self.reset(keep_picks)?),
            Op::AddGap {
                room_id,
                token,
                brought,
            } => {
                self.add_gap(&room_id, token.as_deref(), &brought)?;
                Reply::Done
            }
            Op::NextJob { now } => {
                let job = self.next_job(now)?;
                if job.is_none() && self.backfill_dirty {
                    self.shrink_memory();
                    self.backfill_dirty = false;
                }
                Reply::Job(job)
            }
            Op::JobFailed {
                room_id,
                error,
                retry_at,
                refused,
                gap,
            } => Reply::Count(u64::from(
                self.job_failed(&room_id, &error, retry_at, refused, gap)?,
            )),
            Op::Oldest { room_id } => Reply::Oldest(self.oldest(&room_id)?),
            Op::SealedOf {
                session_ids,
                after,
                limit,
            } => Reply::Sealed(self.sealed_of(&session_ids, after.as_deref(), limit)?),
            Op::SealedToRetry { limit } => {
                self.prune_sealed()?;
                Reply::Sealed(self.sealed_to_retry(limit)?)
            }
            Op::SealedTried { events, at } => {
                let at = (at != 0).then_some(at as i64);
                let tx = self.conn.transaction()?;
                {
                    let now = now_ms();
                    let mut stmt = tx.prepare_cached(&format!(
                        "UPDATE sealed SET tried = COALESCE(?2, {now}), tries = tries + 1 \
                         WHERE event_id = ?1 AND room_id = ?3 AND tried < COALESCE(?2, {now})"
                    ))?;
                    for event in &events {
                        stmt.execute(params![event.event_id, at, event.room_id])?;
                    }
                }
                tx.commit()?;
                Reply::Done
            }
            Op::Search(params) => Reply::Page(self.search(&params)?),
            Op::Count(filter) => Reply::Count(self.count(&filter)?),
            Op::Domains {
                rooms,
                query,
                limit,
            } => Reply::Strings(self.domains(&rooms, &query, limit)?),
            Op::People { kind, rooms, limit } => Reply::People(self.people(kind, &rooms, limit)?),
            Op::Emoji { params, rooms } => Reply::Emoji(self.emoji(&params, &rooms)?),
            Op::Message(params) => Reply::Hit(self.message(&params)?),
            Op::Destroy => {
                self.reset(false)?;
                // The cuts outlive the rest: what was read before this
                // stays out of whatever is made here next.
                let cut = self.meta_number("cut_seq")?;
                self.conn.execute("DELETE FROM meta", [])?;
                self.set_meta("cut_seq", &cut.to_string())?;
                // Nothing is left to read again.
                self.set_meta(LIVE_GAPS_READ, "1")?;
                cut_in(&self.conn, None)?;
                self.finish_removal(true)?;
                Reply::Done
            }
            // The owner closes the index by dropping it.
            Op::Close => Reply::Done,
        })
    }

    /// Asks SQLite to release as much cached page memory as it can.
    pub fn shrink_memory(&self) {
        let _ = self.conn.execute_batch("PRAGMA shrink_memory;");
    }

    fn meta(&self, key: &str) -> Result<Option<String>> {
        meta_in(&self.conn, key)
    }

    fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        set_meta_in(&self.conn, key, value)
    }

    fn meta_number(&self, key: &str) -> Result<u64> {
        number_in(&self.conn, key)
    }

    /// Writes deleted text out of the files (`scrub`), after a removal or
    /// while one written before was not: a removal replayed after a crash
    /// deletes nothing more, and is acknowledged only once this is done.
    fn finish_removal(&self, removed: bool) -> Result<()> {
        if removed || self.meta(SCRUB_PENDING)?.is_some() {
            self.scrub()?;
            self.conn
                .execute("DELETE FROM meta WHERE key = ?1", [SCRUB_PENDING])?;
            // The mark's own change leaves the log too.
            self.scrub()?;
        }
        Ok(())
    }

    /// See [`Op::Claim`].
    pub fn claim(&mut self, owner: &str) -> Result<bool> {
        if let Some(current) = self.meta("owner")? {
            return Ok(current == owner);
        }
        let used: bool = self.conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM meta WHERE key NOT IN ('cut_seq', 'reset_seq', 'removals', 'scrub_pending', 'choice_epoch', 'live_gaps_read')) \
             OR EXISTS (SELECT 1 FROM rooms) \
             OR EXISTS (SELECT 1 FROM messages) OR EXISTS (SELECT 1 FROM sealed) \
             OR EXISTS (SELECT 1 FROM redacted) OR EXISTS (SELECT 1 FROM gaps)",
            [],
            |r| r.get(0),
        )?;
        if used {
            return Ok(false);
        }
        self.set_meta("owner", owner)?;
        Ok(true)
    }

    /// See [`Op::Rebind`]. A retry after writing the new owner succeeds.
    fn rebind(&mut self, previous: &str, owner: &str) -> Result<bool> {
        let Some((previous_user, previous_device)) = previous.split_once(' ') else {
            return Ok(false);
        };
        let Some((user, _)) = owner.split_once(' ') else {
            return Ok(false);
        };
        if !user.starts_with('@') || previous_user != user {
            return Ok(false);
        }
        let changed = self.conn.execute(
            "UPDATE meta SET value = ?1 WHERE key = 'owner'
             AND (value = ?2 OR (?3 AND substr(value, 1, length(?2)) = ?2))",
            rusqlite::params![owner, previous, previous_device.is_empty()],
        )?;
        Ok(changed != 0 || self.meta("owner")?.as_deref() == Some(owner))
    }

    /// Whether indexing is on: it is until turned off.
    pub fn enabled(&self) -> Result<bool> {
        Ok(self.meta("enabled")?.as_deref() != Some("0"))
    }

    /// Whether a choice to index or not was made for this index. Until it
    /// is, the account indexes nothing.
    pub fn settled(&self) -> Result<bool> {
        Ok(self.meta("enabled")?.is_some())
    }

    // Changes.

    /// The epoch jobs are handed out in (see [`Job`]).
    fn epoch(&self) -> Result<u64> {
        Ok(self
            .meta("epoch")?
            .and_then(|e| e.parse().ok())
            .unwrap_or(0))
    }

    /// Calls off every job handed out so far.
    fn next_epoch(&self) -> Result<()> {
        let next = self.epoch()? + 1;
        self.set_meta("epoch", &next.to_string())
    }

    /// Applies what happened, and where fetching got to, at once.
    pub fn apply(
        &mut self,
        changes: &[Change],
        heads: &[Head],
        progress: Option<&Progress>,
    ) -> Result<()> {
        let seen = self.meta_number("cut_seq")?;
        self.apply_in(changes, heads, progress, &[], seen, None)
    }

    /// Whether text read under `choice` may be written now: indexing is on,
    /// and the choice is the one it was read under. Before the backend
    /// knew the choice, the one the index opened with, or the first choice
    /// made after it opened without one.
    fn takes_text(&self, choice: Option<Choice>, enabled: bool) -> Result<bool> {
        let current = self.meta_number(CHOICE)?;
        let first = |at: u64| at == current || (at == 0 && current == 1);
        Ok(enabled
            && match choice {
                None => true,
                Some(Choice::Known(at)) => first(at),
                Some(Choice::Unknown) => first(self.opened_choice),
            })
    }

    fn apply_in(
        &mut self,
        changes: &[Change],
        heads: &[Head],
        progress: Option<&Progress>,
        joined: &[String],
        seen: u64,
        choice: Option<Choice>,
    ) -> Result<()> {
        // What was read before the index was reset is dropped whole.
        if seen < self.meta_number("reset_seq")? {
            return Ok(());
        }
        let epoch = self.epoch()?;
        let enabled = self.takes_text(choice, self.enabled()?)?;
        let tx = self.conn.transaction()?;
        // A room forgotten or deleted after the changes were read takes
        // none of them: they say what it said before.
        let cut_since = |tx: &Transaction<'_>, room: &str| -> Result<bool> {
            let cut: Option<i64> = tx
                .prepare_cached("SELECT seq FROM cuts WHERE room_id = ?1")?
                .query_row([room], |r| r.get(0))
                .optional()?;
            Ok(cut.is_some_and(|cut| cut as u64 > seen))
        };
        // A page of a job called off since it was handed out is dropped
        // whole: its room was un-picked, forgotten or left, the index reset
        // or turned off.
        let current = match progress {
            None => true,
            Some(Progress::Back {
                room_id, epoch: e, ..
            }) => {
                *e == epoch
                    && tx.query_row(
                        "SELECT EXISTS (SELECT 1 FROM rooms WHERE room_id = ?1 \
                         AND picked = 1 AND back_state < 2)",
                        [room_id],
                        |r| r.get::<_, bool>(0),
                    )?
                    && !cut_since(&tx, room_id)?
                    && !is_closed(&tx, room_id)?
            }
            Some(Progress::Gap { id, epoch: e, .. }) => {
                let room: Option<String> = tx
                    .query_row(
                        "SELECT g.room_id FROM gaps g JOIN rooms r \
                         ON r.room_id = g.room_id WHERE g.id = ?1",
                        [id],
                        |r| r.get(0),
                    )
                    .optional()?;
                *e == epoch
                    && match room {
                        Some(room) => !cut_since(&tx, &room)? && !is_closed(&tx, &room)?,
                        None => false,
                    }
            }
        };
        if !current {
            return Ok(());
        }
        for room in joined {
            if cut_since(&tx, room)? {
                continue;
            }
            // A room forgotten waits for the account's own join.
            tx.prepare_cached("DELETE FROM closed WHERE room_id = ?1 AND forgotten = 0")?
                .execute([room])?;
        }
        let mut removed = false;
        for change in changes {
            // What removes text, or a sealed event, is always taken.
            let removes = matches!(change, Change::Redaction { .. } | Change::Unsealed { .. });
            if !removes && cut_since(&tx, change_room(change))? {
                continue;
            }
            // While indexing is off, and in a room the account left, only
            // what removes text is taken.
            if !removes && (!enabled || is_closed(&tx, change_room(change))?) {
                continue;
            }
            match change {
                Change::Message(message) => add_message(&tx, message)?,
                Change::Reaction(reaction) => add_reaction(&tx, reaction)?,
                Change::Edit(edit) => add_edit(&tx, edit)?,
                Change::Redaction { room_id, event_id } => {
                    removed |= redact(&tx, room_id, event_id)?;
                }
                Change::Sealed(sealed) => add_sealed(&tx, sealed)?,
                Change::Unsealed { room_id, event_id } => {
                    tx.execute(
                        "DELETE FROM sealed WHERE event_id = ?1 AND room_id = ?2",
                        [event_id, room_id],
                    )?;
                }
            }
        }
        // A head moves only where the changes it comes with could go in:
        // not while indexing is off, so that what came meanwhile is fetched
        // once it is on again.
        for head in heads {
            if !enabled || cut_since(&tx, &head.room_id)? || is_closed(&tx, &head.room_id)? {
                continue;
            }
            ensure_room(&tx, &head.room_id)?;
            tx.execute(
                "UPDATE rooms SET head_event = ?2, head_ts = ?3 \
                 WHERE room_id = ?1 AND (head_ts IS NULL OR head_ts <= ?3)",
                params![head.room_id, head.event_id, head.ts as i64],
            )?;
        }
        match progress {
            Some(Progress::Back {
                room_id,
                token,
                done,
                from,
                ..
            }) => {
                tx.execute("DELETE FROM meta WHERE key = ?1", [refused_key(room_id)])?;
                match from {
                    Some(from) => set_meta_in(&tx, &back_from_key(room_id), from)?,
                    None => {
                        tx.execute("DELETE FROM meta WHERE key = ?1", [back_from_key(room_id)])?;
                    }
                }
                tx.execute(
                    "UPDATE rooms SET back_token = ?2, back_state = ?3, failures = 0, \
                     error = NULL, retry_at = 0, \
                     turn = (SELECT COALESCE(MAX(turn), 0) + 1 FROM rooms) WHERE room_id = ?1",
                    params![room_id, token, if *done { 2 } else { 1 }],
                )?;
            }
            Some(Progress::Gap {
                id, token, done, ..
            }) => {
                let room: Option<String> = tx
                    .query_row("SELECT room_id FROM gaps WHERE id = ?1", [id], |r| r.get(0))
                    .optional()?;
                if *done {
                    tx.execute("DELETE FROM gaps WHERE id = ?1", [id])?;
                } else {
                    tx.execute(
                        "UPDATE gaps SET token = ?2 WHERE id = ?1",
                        params![id, token],
                    )?;
                }
                if let Some(room) = room {
                    tx.execute("DELETE FROM meta WHERE key = ?1", [refused_key(&room)])?;
                    tx.execute(
                        "UPDATE rooms SET failures = 0, error = NULL, retry_at = 0, \
                         turn = (SELECT COALESCE(MAX(turn), 0) + 1 FROM rooms) \
                         WHERE room_id = ?1",
                        [room],
                    )?;
                }
            }
            None => {}
        }
        if removed {
            mark_removed(&tx)?;
        }
        tx.commit()?;
        self.finish_removal(removed)
    }

    /// Applies redactions on their own (`Op::Remove`), marked as to be
    /// written out of the files in the same transaction, then written out.
    fn remove_in(&mut self, changes: &[Change]) -> Result<()> {
        let tx = self.conn.transaction()?;
        let mut removed = false;
        for change in changes {
            if let Change::Redaction { room_id, event_id } = change {
                removed |= redact(&tx, room_id, event_id)?;
            }
        }
        if removed {
            mark_removed(&tx)?;
        }
        tx.commit()?;
        self.finish_removal(removed)
    }

    // Rooms and history.

    fn picked(&self) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT room_id FROM rooms WHERE picked = 1 ORDER BY room_id")?;
        stmt.query_map([], |r| r.get(0))?.collect()
    }

    fn pick(&mut self, room_id: &str, picked: bool) -> Result<()> {
        let tx = self.conn.transaction()?;
        ensure_room(&tx, room_id)?;
        tx.execute(
            "UPDATE rooms SET picked = ?2, failures = 0, error = NULL, retry_at = 0 \
             WHERE room_id = ?1",
            params![room_id, picked],
        )?;
        // What arrived while the room was not picked is fetched, back to
        // where the index had the room complete; a room whose history was
        // never fetched has it all fetched, from its newest event.
        let fetched: bool = tx.query_row(
            "SELECT back_state > 0 FROM rooms WHERE room_id = ?1",
            [room_id],
            |r| r.get(0),
        )?;
        if picked && fetched {
            insert_gap(&tx, room_id, None)?;
        }
        tx.commit()?;
        self.next_epoch()
    }

    /// See [`Op::Reopen`]. A room not closed keeps its cut: what is on
    /// its way to it stays good.
    fn reopen(&mut self, room_id: &str) -> Result<u64> {
        let tx = self.conn.transaction()?;
        let closed = tx.execute("DELETE FROM closed WHERE room_id = ?1", [room_id])? > 0;
        let cut = if closed {
            // A cut that removes nothing: no scrub is due for it.
            let seq = next_in(&tx, "cut_seq")?;
            set_meta_in(&tx, "cut_seq", &seq.to_string())?;
            tx.execute(
                "INSERT INTO cuts (room_id, seq) VALUES (?1, ?2) \
                 ON CONFLICT (room_id) DO UPDATE SET seq = excluded.seq",
                params![room_id, seq as i64],
            )?;
            seq
        } else {
            number_in(&tx, "cut_seq")?
        };
        tx.commit()?;
        Ok(cut)
    }

    fn add_gap(&mut self, room_id: &str, token: Option<&str>, brought: &[String]) -> Result<()> {
        let tx = self.conn.transaction()?;
        let head: Option<String> = tx
            .query_row(
                "SELECT head_event FROM rooms WHERE room_id = ?1",
                [room_id],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        // The sync brought the head again: nothing between was skipped.
        if !head.is_some_and(|head| brought.contains(&head)) {
            insert_gap(&tx, room_id, token)?;
        }
        tx.commit()
    }

    /// The account left `room_id`, or forgot it with `forget`: then its
    /// cut.
    fn leave(&mut self, room_id: &str, forget: bool) -> Result<Option<u64>> {
        if forget {
            return self.forget(room_id, true).map(Some);
        }
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO closed (room_id) VALUES (?1) ON CONFLICT DO NOTHING",
            [room_id],
        )?;
        tx.execute("UPDATE rooms SET picked = 0 WHERE room_id = ?1", [room_id])?;
        // Its gaps stay, handed out to no one while it is left: joined again,
        // what an earlier sync skipped is still fetched.
        // The sealed events let go count as missing: the room's history is
        // not shown as complete without them, if it is joined again.
        tx.execute(
            "UPDATE rooms SET missing = missing + \
             (SELECT COUNT(*) FROM sealed WHERE room_id = ?1) WHERE room_id = ?1",
            [room_id],
        )?;
        tx.execute("DELETE FROM sealed WHERE room_id = ?1", [room_id])?;
        tx.commit()?;
        self.next_epoch()?;
        Ok(None)
    }

    /// Deletes what the index has of `room_id`, and with `leave` takes it
    /// as forgotten, the forget not confirmed yet, in one transaction with
    /// its cut and the mark that the files still hold its text; answers the
    /// cut once the text is written out of the files.
    fn forget(&mut self, room_id: &str, leave: bool) -> Result<u64> {
        let tx = self.conn.transaction()?;
        purge(&tx, room_id, true)?;
        if leave {
            tx.execute(
                "INSERT INTO closed (room_id, forgotten) VALUES (?1, 1) \
                 ON CONFLICT (room_id) DO UPDATE SET forgotten = 1",
                [room_id],
            )?;
        }
        let cut = cut_in(&tx, Some(room_id))?;
        // The history jobs handed out before it are stale with it.
        set_meta_in(&tx, "epoch", &next_in(&tx, "epoch")?.to_string())?;
        tx.commit()?;
        self.finish_removal(true)?;
        Ok(cut)
    }

    /// See [`Op::Invalidate`]: one transaction with the room's cut, so that
    /// nothing read before it is written after it.
    fn invalidate(&mut self, room_id: &str, source: &str, seq: u64) -> Result<u64> {
        let tx = self.conn.transaction()?;
        let applied: Option<(String, i64)> = tx
            .query_row(
                "SELECT source, seq FROM invalidated WHERE room_id = ?1",
                [room_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if applied.is_some_and(|(s, q)| s == source && q as u64 >= seq) {
            drop(tx);
            // Applied, but its text may still be in the files: written out
            // before it counts as done.
            self.finish_removal(false)?;
            return self.meta_number("cut_seq");
        }
        let picked: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM rooms WHERE room_id = ?1 AND picked = 1)",
            [room_id],
            |r| r.get(0),
        )?;
        purge(&tx, room_id, false)?;
        if picked {
            // From its newest event, as a room picked anew.
            ensure_room(&tx, room_id)?;
            tx.execute("UPDATE rooms SET picked = 1 WHERE room_id = ?1", [room_id])?;
        }
        tx.execute(
            "INSERT INTO invalidated (room_id, source, seq) VALUES (?1, ?2, ?3) \
             ON CONFLICT (room_id) DO UPDATE SET source = excluded.source, seq = excluded.seq",
            params![room_id, source, seq as i64],
        )?;
        let cut = cut_in(&tx, Some(room_id))?;
        // The history jobs handed out before it are stale with it.
        set_meta_in(&tx, "epoch", &next_in(&tx, "epoch")?.to_string())?;
        tx.commit()?;
        self.finish_removal(true)?;
        Ok(cut)
    }

    /// See [`Op::Repair`]: every room's text goes in one transaction with
    /// the cut, the picks are made again from their newest events, and the
    /// tombstones (`redacted`), the choice and the forgotten rooms stay. A
    /// replay only writes what was deleted out of the files.
    fn repair(&mut self, source: &str, seq: u64) -> Result<u64> {
        let tx = self.conn.transaction()?;
        let applied: Option<(String, i64)> = tx
            .query_row(
                "SELECT source, seq FROM invalidated WHERE room_id = ?1",
                [REPAIRED],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if applied.is_some_and(|(s, q)| s == source && q as u64 >= seq) {
            drop(tx);
            self.finish_removal(false)?;
            return self.meta_number("cut_seq");
        }
        let picks: Vec<String> = {
            let mut picked = tx.prepare("SELECT room_id FROM rooms WHERE picked = 1")?;
            picked.query_map([], |r| r.get(0))?.collect::<Result<_>>()?
        };
        for table in [
            "messages",
            "mentions",
            "domains",
            "reactions",
            "emoji",
            "edits",
            "sealed",
            "gaps",
            "rooms",
        ] {
            tx.execute(&format!("DELETE FROM {table}"), [])?;
        }
        tx.execute("INSERT INTO fts (fts) VALUES ('delete-all')", [])?;
        for room in &picks {
            ensure_room(&tx, room)?;
            tx.execute("UPDATE rooms SET picked = 1 WHERE room_id = ?1", [room])?;
        }
        tx.execute(
            "INSERT INTO invalidated (room_id, source, seq) VALUES (?1, ?2, ?3) \
             ON CONFLICT (room_id) DO UPDATE SET source = excluded.source, seq = excluded.seq",
            params![REPAIRED, source, seq as i64],
        )?;
        let cut = cut_in(&tx, None)?;
        set_meta_in(&tx, "epoch", &next_in(&tx, "epoch")?.to_string())?;
        tx.commit()?;
        self.finish_removal(true)?;
        Ok(cut)
    }

    /// Makes what was deleted unreadable in the files: `secure_delete`
    /// zeroes it in the database's pages, the free pages go, and the
    /// write-ahead log, which still holds the pages as they were before, is
    /// written back and emptied. The rollback journal of the web host is
    /// emptied by every commit.
    /// A checkpoint that another connection keeps from finishing is tried
    /// again, and the deletion is not acknowledged until one finishes.
    fn scrub(&self) -> Result<()> {
        self.conn.execute_batch("PRAGMA incremental_vacuum;")?;
        for attempt in 0..CHECKPOINT_TRIES {
            // Busy, pages in the log, pages written back; without a log,
            // as on the web, never busy.
            let busy: i64 = self
                .conn
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
            if busy == 0 {
                return Ok(());
            }
            #[cfg(not(target_family = "wasm"))]
            std::thread::sleep(std::time::Duration::from_millis(10 * (attempt + 1)));
            #[cfg(target_family = "wasm")]
            let _ = attempt;
        }
        Err(Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
            Some("the deleted text could not be written out of the log".to_owned()),
        ))
    }

    /// Deletes everything but the picks with `keep_picks`, in one
    /// transaction with its cut; answers the cut.
    fn reset(&mut self, keep_picks: bool) -> Result<u64> {
        let picks = if keep_picks {
            self.picked()?
        } else {
            Vec::new()
        };
        let tx = self.conn.transaction()?;
        for table in [
            "messages",
            "mentions",
            "domains",
            "reactions",
            "emoji",
            "edits",
            "redacted",
            "sealed",
            "gaps",
            "rooms",
        ] {
            tx.execute(&format!("DELETE FROM {table}"), [])?;
        }
        tx.execute("INSERT INTO fts (fts) VALUES ('delete-all')", [])?;
        for room in &picks {
            ensure_room(&tx, room)?;
            tx.execute("UPDATE rooms SET picked = 1 WHERE room_id = ?1", [room])?;
        }
        let cut = cut_in(&tx, None)?;
        tx.commit()?;
        self.next_epoch()?;
        self.finish_removal(true)?;
        Ok(cut)
    }

    /// See [`Op::JobFailed`]. The refusals in a row are counted per room
    /// (`refused:<room>` in `meta`), and the count ends with any page the
    /// room's history writes.
    fn job_failed(
        &mut self,
        room_id: &str,
        error: &str,
        retry_at: u64,
        refused: bool,
        gap: Option<i64>,
    ) -> Result<bool> {
        let mut restarted = false;
        let tx = self.conn.transaction()?;
        let counted = tx.execute(
            "UPDATE rooms SET failures = failures + 1, error = ?2, retry_at = ?3 \
             WHERE room_id = ?1 AND retry_at <> ?3",
            params![room_id, error, retry_at as i64],
        )? > 0;
        if counted && refused {
            let key = refused_key(room_id);
            let refusals = number_in(&tx, &key)? + 1;
            if refusals >= REFUSALS_BEFORE_RESTART {
                match gap {
                    Some(id) => {
                        tx.execute(
                            "UPDATE gaps SET token = NULL WHERE id = ?1 AND room_id = ?2",
                            params![id, room_id],
                        )?;
                    }
                    None => {
                        // Where the last page started, once; then the
                        // newest event.
                        let from_key = back_from_key(room_id);
                        let from = meta_in(&tx, &from_key)?;
                        tx.execute("DELETE FROM meta WHERE key = ?1", [&from_key])?;
                        tx.execute(
                            "UPDATE rooms SET back_token = CASE WHEN ?2 IS NOT back_token \
                             THEN ?2 END WHERE room_id = ?1 AND back_state < 2",
                            params![room_id, from],
                        )?;
                    }
                }
                tx.execute(
                    "UPDATE rooms SET failures = 0, error = NULL, retry_at = 0 WHERE room_id = ?1",
                    [room_id],
                )?;
                tx.execute("DELETE FROM meta WHERE key = ?1", [&key])?;
                restarted = true;
            } else {
                set_meta_in(&tx, &key, &refusals.to_string())?;
            }
        }
        tx.commit()?;
        Ok(restarted)
    }

    /// See [`Op::Oldest`].
    fn oldest(&self, room_id: &str) -> Result<Option<u64>> {
        self.conn
            .query_row(
                "SELECT MIN(ts) FROM (\
                 SELECT MIN(ts) AS ts FROM messages WHERE room_id = ?1 \
                 UNION ALL SELECT MIN(ts) FROM edits WHERE room_id = ?1 \
                 UNION ALL SELECT MIN(ts) FROM reactions WHERE room_id = ?1 \
                 UNION ALL SELECT MIN(ts) FROM sealed WHERE room_id = ?1)",
                [room_id],
                |r| r.get::<_, Option<i64>>(0),
            )
            .map(|ts| ts.map(|ts| ts.max(0) as u64))
    }

    /// The next page to fetch. First the stretches of picked rooms and the
    /// short ones of the others (back to their head), then the walks back of
    /// picked rooms, and last the long reads of rooms not picked that have
    /// no head to stop at (`Job::is_long`), the room with the newest message
    /// first: they can take many pages, and go at their own pace.
    fn next_job(&self, now: u64) -> Result<Option<Job>> {
        let epoch = self.epoch()?;
        let gap = |filter: &str, order: &str| -> Result<Option<Job>> {
            self.conn
                .query_row(
                    &format!(
                        "SELECT g.id, g.room_id, g.token, g.stop_event, g.stop_ts, r.picked \
                         FROM gaps g JOIN rooms r ON r.room_id = g.room_id \
                         WHERE r.retry_at <= ?1 \
                         AND g.room_id NOT IN (SELECT room_id FROM closed) AND ({filter}) \
                         ORDER BY {order} LIMIT 1"
                    ),
                    [now as i64],
                    |r| {
                        Ok(Job::Gap {
                            id: r.get(0)?,
                            room_id: r.get(1)?,
                            token: r.get(2)?,
                            stop_event: r.get(3)?,
                            stop_ts: r.get::<_, i64>(4)? as u64,
                            epoch,
                            live_only: !r.get::<_, bool>(5)?,
                        })
                    },
                )
                .optional()
        };
        if let Some(job) = gap("r.picked = 1 OR g.stop_event <> ''", "r.turn, g.id")? {
            return Ok(Some(job));
        }
        let back = self
            .conn
            .query_row(
                "SELECT room_id, back_token FROM rooms \
                 WHERE picked = 1 AND back_state < 2 AND retry_at <= ?1 \
                 ORDER BY turn, room_id LIMIT 1",
                [now as i64],
                |r| {
                    Ok(Job::Back {
                        room_id: r.get(0)?,
                        token: r.get(1)?,
                        epoch,
                    })
                },
            )
            .optional()?;
        if back.is_some() {
            return Ok(back);
        }
        gap(
            "r.picked = 0 AND g.stop_event = ''",
            "r.newest IS NULL, r.newest DESC, g.id",
        )
    }

    /// When the next job falls due, if one is waiting for a retry.
    pub fn next_retry(&self) -> Result<Option<u64>> {
        self.conn
            .query_row(
                "SELECT MIN(retry_at) FROM rooms WHERE retry_at > 0 \
                 AND ((picked = 1 AND back_state < 2) OR room_id IN (SELECT room_id FROM gaps)) \
                 AND room_id NOT IN (SELECT room_id FROM closed)",
                [],
                |r| r.get::<_, Option<i64>>(0),
            )
            .map(|t| t.map(|t| t as u64))
    }

    fn state(&self) -> Result<IndexState> {
        let mut waiting: HashMap<String, u64> = HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT room_id, COUNT(*) FROM sealed GROUP BY room_id")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
            for row in rows {
                let (room, count) = row?;
                waiting.insert(room, count as u64);
            }
        }
        let mut gaps = HashMap::<String, (u64, IndexGap)>::new();
        {
            let mut stmt = self.conn.prepare(
                "SELECT room_id, id, token, stop_event, stop_ts FROM gaps ORDER BY room_id, id",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get(0)?,
                    IndexGap {
                        id: r.get(1)?,
                        token: r.get(2)?,
                        stop_event: r.get(3)?,
                        stop_ts: r.get::<_, i64>(4)? as u64,
                    },
                ))
            })?;
            for row in rows {
                let (room, gap) = row?;
                gaps.entry(room)
                    .and_modify(|(count, _)| *count += 1)
                    .or_insert((1, gap));
            }
        }
        let mut stmt = self.conn.prepare(
            "SELECT room_id, picked, back_state, messages, oldest, newest, failures, error, \
             missing, head_event, head_ts, back_token, retry_at \
             FROM rooms WHERE messages > 0 OR picked = 1 OR back_state > 0 \
             OR missing > 0 OR room_id IN (SELECT room_id FROM sealed) ORDER BY room_id",
        )?;
        let rooms = stmt
            .query_map([], |r| {
                let room_id: String = r.get(0)?;
                let picked: bool = r.get(1)?;
                let back_state: i64 = r.get(2)?;
                let failures: i64 = r.get(6)?;
                let error: Option<String> = r.get(7)?;
                let missing = r.get::<_, i64>(8)? as u64;
                let history = if !picked {
                    HistoryState::NotPicked
                } else if failures > 0 {
                    HistoryState::Retrying
                } else if back_state == 2 && !gaps.contains_key(&room_id) {
                    // Fetched, but what was let go is not in.
                    if missing > 0 {
                        HistoryState::Incomplete
                    } else {
                        HistoryState::Complete
                    }
                } else {
                    HistoryState::Fetching
                };
                let (pending_gaps, next_gap) = gaps
                    .remove(&room_id)
                    .map_or((0, None), |(count, gap)| (count, Some(gap)));
                let retry_at: i64 = r.get(12)?;
                Ok(IndexedRoom {
                    waiting_for_keys: waiting.get(&room_id).copied().unwrap_or(0),
                    room_id,
                    messages: r.get::<_, i64>(3)? as u64,
                    picked,
                    history,
                    oldest: r.get::<_, Option<i64>>(4)?.map(|t| t as u64),
                    newest: r.get::<_, Option<i64>>(5)?.map(|t| t as u64),
                    error: if failures > 0 { error } else { None },
                    missing,
                    progress: IndexProgress {
                        head_event: r.get(9)?,
                        head_ts: r.get::<_, Option<i64>>(10)?.map(|ts| ts as u64),
                        back_token: r.get(11)?,
                        failures: failures as u64,
                        retry_at: (retry_at > 0).then_some(retry_at as u64),
                        pending_gaps,
                        next_gap,
                    },
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(IndexState {
            enabled: self.enabled()?,
            settled: self.settled()?,
            unavailable: None,
            rooms,
            ..IndexState::default()
        })
    }

    /// The sealed events of these sessions after `after`, `limit` at most,
    /// in the order of their IDs.
    fn sealed_of(
        &self,
        session_ids: &[String],
        after: Option<&str>,
        limit: u32,
    ) -> Result<Vec<Sealed>> {
        if session_ids.is_empty() {
            return Ok(Vec::new());
        }
        let sql = format!(
            "SELECT event_id, room_id, session_id, ts, raw FROM sealed \
             WHERE session_id IN ({}) AND event_id > ? ORDER BY event_id LIMIT ?",
            placeholders(session_ids.len())
        );
        let mut bind: Vec<Value> = session_ids.iter().map(|s| Value::from(s.clone())).collect();
        bind.push(Value::from(after.unwrap_or("").to_owned()));
        bind.push(Value::from(i64::from(if limit == 0 {
            u32::MAX
        } else {
            limit
        })));
        let mut stmt = self.conn.prepare(&sql)?;
        stmt.query_map(rusqlite::params_from_iter(bind), sealed_row)?
            .collect()
    }

    /// Lets go of the sealed events that waited too long for their keys, and
    /// of the oldest beyond the most that wait.
    fn prune_sealed(&self) -> Result<()> {
        self.prune_sealed_past(SEALED_MAX_AGE_MS, SEALED_MAX)
    }

    /// Each room's count of what was let go (`rooms.missing`) grows by what
    /// goes from it, so that its history is not shown as complete.
    fn prune_sealed_past(&self, max_age_ms: i64, max: i64) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        let old = format!("stored < {} - ?1", now_ms());
        let beyond =
            "event_id IN (SELECT event_id FROM sealed ORDER BY ts DESC LIMIT -1 OFFSET ?1)";
        for (which, bound) in [(old.as_str(), max_age_ms), (beyond, max)] {
            let gone: Vec<(String, i64)> = tx
                .prepare(&format!(
                    "SELECT room_id, COUNT(*) FROM sealed WHERE {which} GROUP BY room_id"
                ))?
                .query_map([bound], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_>>()?;
            for (room_id, count) in &gone {
                ensure_room(&tx, room_id)?;
                tx.execute(
                    "UPDATE rooms SET missing = missing + ?2 WHERE room_id = ?1",
                    params![room_id, count],
                )?;
            }
            tx.execute(&format!("DELETE FROM sealed WHERE {which}"), [bound])?;
        }
        tx.commit()
    }

    fn sealed_to_retry(&self, limit: u32) -> Result<Vec<Sealed>> {
        let mut stmt = self.conn.prepare(
            "SELECT event_id, room_id, session_id, ts, raw FROM sealed \
             ORDER BY tried, ts DESC LIMIT ?1",
        )?;
        stmt.query_map([limit], sealed_row)?.collect()
    }

    // Searching.

    /// The conditions of a search, as SQL on `messages m` and its bindings.
    /// `None` when it cannot find anything.
    fn conditions(filter: &SearchFilter) -> Option<(Vec<String>, Vec<Value>, Option<String>)> {
        if filter.rooms.is_empty() {
            return None;
        }
        let fts = if text::has_terms(&filter.terms) {
            Some(text::query(&filter.terms)?)
        } else {
            None
        };
        let mut sql = Vec::new();
        let mut bind: Vec<Value> = Vec::new();
        sql.push(format!(
            "m.room_id IN ({})",
            placeholders(filter.rooms.len())
        ));
        bind.extend(filter.rooms.iter().cloned().map(Value::Text));
        if !filter.senders.is_empty() {
            sql.push(format!(
                "m.sender IN ({})",
                placeholders(filter.senders.len())
            ));
            bind.extend(filter.senders.iter().cloned().map(Value::Text));
        }
        if !filter.excluded_senders.is_empty() {
            sql.push(format!(
                "m.sender NOT IN ({})",
                placeholders(filter.excluded_senders.len())
            ));
            bind.extend(filter.excluded_senders.iter().cloned().map(Value::Text));
        }
        if filter.mentions_me {
            sql.push("m.mentions_me = 1".to_owned());
        }
        if filter.mentions_room {
            sql.push("m.mentions_room = 1".to_owned());
        }
        if !filter.mentioned.is_empty() {
            sql.push(format!(
                "EXISTS (SELECT 1 FROM mentions x WHERE x.message = m.id AND x.user_id IN ({}))",
                placeholders(filter.mentioned.len())
            ));
            bind.extend(filter.mentioned.iter().cloned().map(Value::Text));
        }
        if !filter.domains.is_empty() {
            let domains: Vec<String> = filter
                .domains
                .iter()
                .map(|d| d.trim().to_lowercase())
                .filter(|d| !d.is_empty())
                .collect();
            if !domains.is_empty() {
                sql.push(format!(
                    "EXISTS (SELECT 1 FROM domains d WHERE d.message = m.id AND d.domain IN ({}))",
                    placeholders(domains.len())
                ));
                bind.extend(domains.into_iter().map(Value::Text));
            }
        }
        if !filter.has.is_empty() {
            let mut any = Vec::new();
            let msgtypes: Vec<&str> = filter
                .has
                .iter()
                .filter_map(|has| match has {
                    HasKind::Image => Some("m.image"),
                    HasKind::Video => Some("m.video"),
                    HasKind::Audio => Some("m.audio"),
                    HasKind::File => Some("m.file"),
                    HasKind::Location => Some("m.location"),
                    _ => None,
                })
                .collect();
            if !msgtypes.is_empty() {
                any.push(format!("m.msgtype IN ({})", placeholders(msgtypes.len())));
                bind.extend(msgtypes.into_iter().map(|t| Value::Text(t.to_owned())));
            }
            if filter.has.contains(&HasKind::Sticker) {
                any.push("m.kind = 1".to_owned());
            }
            if filter.has.contains(&HasKind::Poll) {
                any.push("m.kind = 2".to_owned());
            }
            if filter.has.contains(&HasKind::Url) {
                any.push("m.has_url = 1".to_owned());
            }
            sql.push(format!("({})", any.join(" OR ")));
        }
        let mut any = Vec::new();
        for predicate in &filter.reactions {
            match (predicate.keys.is_empty(), &predicate.sender) {
                (true, None) => {}
                (false, sender) => {
                    let mut clause = format!(
                        "EXISTS (SELECT 1 FROM reactions r WHERE r.target = m.event_id \
                         AND r.room_id = m.room_id AND r.key IN ({})",
                        placeholders(predicate.keys.len())
                    );
                    bind.extend(predicate.keys.iter().cloned().map(Value::Text));
                    if let Some(sender) = sender {
                        clause.push_str(" AND r.sender = ?");
                        bind.push(Value::Text(sender.clone()));
                    }
                    clause.push(')');
                    any.push(clause);
                }
                (true, Some(sender)) => {
                    any.push(
                        "EXISTS (SELECT 1 FROM reactions r WHERE r.target = m.event_id \
                         AND r.room_id = m.room_id AND r.sender = ?)"
                            .to_owned(),
                    );
                    bind.push(Value::Text(sender.clone()));
                }
            }
        }
        if !any.is_empty() {
            sql.push(format!("({})", any.join(" OR ")));
        }
        if let Some(after) = filter.after {
            sql.push("m.ts >= ?".to_owned());
            bind.push(Value::Integer(after as i64));
        }
        if let Some(before) = filter.before {
            sql.push("m.ts <= ?".to_owned());
            bind.push(Value::Integer(before as i64));
        }
        Some((sql, bind, fts))
    }

    pub fn search(&self, params: &SearchParams) -> Result<SearchPage> {
        let Some((mut sql, mut bind, fts)) = Self::conditions(&params.filter) else {
            return Ok(SearchPage::default());
        };
        let limit = params.limit.clamp(1, PAGE_MAX) as i64;
        let rank = params.order == SearchOrder::Rank && fts.is_some();
        let oldest = params.order == SearchOrder::Oldest;
        let mut offset = 0i64;
        // A word search lists hits in the order of their ids, which is the
        // order of their timestamps; other searches use the timestamps.
        let key = if fts.is_some() {
            "fts.rowid"
        } else {
            "(m.ts, m.id)"
        };
        if rank {
            offset = params
                .cursor
                .as_deref()
                .and_then(|c| c.strip_prefix("o:"))
                .and_then(|o| o.parse().ok())
                .unwrap_or(0);
        } else if let Some((ts, id)) = params.cursor.as_deref().and_then(parse_cursor) {
            let op = if oldest { ">" } else { "<" };
            if fts.is_some() {
                sql.push(format!("{key} {op} ?"));
            } else {
                sql.push(format!("{key} {op} (?, ?)"));
                bind.push(Value::Integer(ts as i64));
            }
            bind.push(Value::Integer(id));
        }
        let from = match &fts {
            Some(query) => {
                sql.insert(0, "fts MATCH ?".to_owned());
                bind.insert(0, Value::Text(query.clone()));
                FTS_FROM
            }
            None => "messages m",
        };
        let order = match (fts.is_some(), oldest) {
            (true, false) => "fts.rowid DESC",
            (true, true) => "fts.rowid ASC",
            (false, false) => "m.ts DESC, m.id DESC",
            (false, true) => "m.ts ASC, m.id ASC",
        };
        bind.push(Value::Integer(limit + 1));
        bind.push(Value::Integer(offset));
        let query = if rank {
            // Ranks the hits by what the index holds of them, then reads
            // only the page's messages.
            format!(
                "SELECT {} FROM (SELECT fts.rowid AS hit, bm25(fts) AS score FROM {FTS_FROM} \
                 WHERE {} ORDER BY score, fts.rowid DESC LIMIT ? OFFSET ?) h \
                 JOIN messages o ON o.id = h.hit ORDER BY h.score, o.id DESC",
                MESSAGE_COLUMNS.replace("m.", "o."),
                sql.join(" AND ")
            )
        } else {
            format!(
                "SELECT {MESSAGE_COLUMNS} FROM {from} WHERE {} ORDER BY {order} LIMIT ? OFFSET ?",
                sql.join(" AND ")
            )
        };
        let mut stmt = self.conn.prepare(&query)?;
        let mut rows = stmt
            .query_map(params_from_iter(bind), Row::read)?
            .collect::<Result<Vec<_>>>()?;
        let more = rows.len() as i64 > limit;
        rows.truncate(limit as usize);
        let next = match rows.last() {
            Some(_) if more && rank => Some(format!("o:{}", offset + limit)),
            Some(last) if more => Some(format!("t:{}:{}", last.ts, last.id)),
            _ => None,
        };
        let forced: Vec<String> = params
            .filter
            .reactions
            .iter()
            .flat_map(|p| p.keys.iter().cloned())
            .collect();
        let results = self.hits(rows, &forced)?;
        Ok(SearchPage {
            results,
            next,
            ..SearchPage::default()
        })
    }

    pub fn count(&self, filter: &SearchFilter) -> Result<u64> {
        let Some((mut sql, mut bind, fts)) = Self::conditions(filter) else {
            return Ok(0);
        };
        let from = match fts {
            Some(query) => {
                sql.insert(0, "fts MATCH ?".to_owned());
                bind.insert(0, Value::Text(query));
                FTS_FROM
            }
            None => "messages m",
        };
        let query = format!("SELECT COUNT(*) FROM {from} WHERE {}", sql.join(" AND "));
        self.conn
            .query_row(&query, params_from_iter(bind), |r| r.get::<_, i64>(0))
            .map(|n| n as u64)
    }

    fn message(&self, params: &MessageParams) -> Result<Option<SearchHit>> {
        let row = self
            .conn
            .query_row(
                &format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages m WHERE m.event_id = ?1 \
                     AND m.room_id = ?2"
                ),
                [&params.event_id, &params.room_id],
                Row::read,
            )
            .optional()?;
        let Some(row) = row else { return Ok(None) };
        let debug = params
            .debug_filter
            .as_ref()
            .map(|filter| self.match_debug(row.id, filter))
            .transpose()?;
        let mut hit = self.hits(vec![row], &[])?.pop();
        if let Some(hit) = &mut hit {
            hit.debug = debug;
        }
        Ok(hit)
    }

    fn match_debug(&self, id: i64, filter: &SearchFilter) -> Result<SearchMatchDebug> {
        let search_text: String =
            self.conn
                .query_row("SELECT text FROM messages WHERE id = ?", [id], |r| r.get(0))?;
        let (fts_query, matched) = match Self::conditions(filter) {
            Some((mut conditions, mut bind, fts_query)) => {
                let from = if let Some(query) = &fts_query {
                    conditions.insert(0, "fts MATCH ?".to_owned());
                    bind.insert(0, Value::Text(query.clone()));
                    FTS_FROM
                } else {
                    "messages m"
                };
                conditions.push("m.id = ?".to_owned());
                bind.push(Value::Integer(id));
                let sql = format!(
                    "SELECT EXISTS (SELECT 1 FROM {from} WHERE {})",
                    conditions.join(" AND ")
                );
                (
                    fts_query,
                    self.conn
                        .query_row(&sql, params_from_iter(bind), |r| r.get(0))?,
                )
            }
            None => (None, false),
        };
        Ok(SearchMatchDebug {
            row_id: id,
            fts_search_text: text::normalize(&search_text),
            search_text,
            fts_query,
            matched,
        })
    }

    /// Results with their reactions.
    fn hits(&self, rows: Vec<Row>, forced: &[String]) -> Result<Vec<SearchHit>> {
        let mut reactions: HashMap<String, Vec<ReactionCount>> = HashMap::new();
        if !rows.is_empty() {
            // Reactions count only from the message's own room, and a
            // custom emoji is named as the message's own reactions named it.
            let ids: Vec<Value> = rows
                .iter()
                .flat_map(|r| {
                    [
                        Value::Text(r.event_id.clone()),
                        Value::Text(r.room_id.clone()),
                    ]
                })
                .collect();
            let query = format!(
                "SELECT r.target, r.key, COUNT(*), MAX(r.ts), MAX(r.shortcode) \
                 FROM reactions r WHERE (r.target, r.room_id) IN (VALUES {}) \
                 GROUP BY r.target, r.key \
                 ORDER BY r.target, COUNT(*) DESC, MAX(r.ts) DESC, r.key",
                vec!["(?, ?)"; rows.len()].join(",")
            );
            let mut stmt = self.conn.prepare(&query)?;
            let found = stmt.query_map(params_from_iter(ids), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    ReactionCount {
                        key: r.get(1)?,
                        count: r.get::<_, i64>(2)? as u32,
                        latest: r.get::<_, i64>(3)? as u64,
                        shortcode: r.get(4)?,
                    },
                ))
            })?;
            for row in found {
                let (target, count) = row?;
                let list = reactions.entry(target).or_default();
                if list.len() < TOP_REACTIONS || forced.contains(&count.key) {
                    list.push(count);
                }
            }
        }
        Ok(rows
            .into_iter()
            .map(|row| {
                let reactions = reactions.remove(&row.event_id).unwrap_or_default();
                row.hit(reactions)
            })
            .collect())
    }

    fn domains(&self, rooms: &[String], query: &str, limit: u32) -> Result<Vec<String>> {
        if rooms.is_empty() {
            return Ok(Vec::new());
        }
        let query = query.trim().to_lowercase();
        let sql = format!(
            "SELECT d.domain FROM domains d JOIN messages m ON m.id = d.message \
             WHERE m.room_id IN ({}) AND d.domain LIKE ? ESCAPE '\\' \
             GROUP BY d.domain ORDER BY COUNT(*) DESC, MAX(m.ts) DESC, d.domain LIMIT ?",
            placeholders(rooms.len())
        );
        let mut bind: Vec<Value> = rooms.iter().cloned().map(Value::Text).collect();
        bind.push(Value::Text(contains_pattern(&query)));
        bind.push(Value::Integer(limit.clamp(1, 200) as i64));
        let mut stmt = self.conn.prepare(&sql)?;
        stmt.query_map(params_from_iter(bind), |r| r.get(0))?
            .collect()
    }

    /// The latest `limit` people, when the newest `NEWEST` messages tell
    /// them: of many messages, a small part is read. `None` when they do not,
    /// and for reactions, which are not kept in the order of time.
    fn people_among_newest(
        &self,
        kind: SuggestKind,
        rooms: &[String],
        limit: usize,
    ) -> Result<Option<Vec<LastActive>>> {
        // A message's id is in the order of the timestamps (`message_id`).
        let sql = match (kind, rooms) {
            (SuggestKind::Senders, [_]) => {
                "SELECT sender, room_id, ts FROM messages WHERE room_id = ?2 \
                 ORDER BY ts DESC LIMIT ?1"
            }
            (SuggestKind::Senders, _) => {
                "SELECT sender, room_id, ts FROM messages WHERE ?2 != '' ORDER BY id DESC LIMIT ?1"
            }
            // The order of a cross join is kept: from the mentions.
            (SuggestKind::Mentioned, _) => {
                "SELECT x.user_id, m.room_id, m.ts FROM mentions x \
                 CROSS JOIN messages m ON m.id = x.message WHERE ?2 != '' \
                 ORDER BY x.message DESC LIMIT ?1"
            }
            _ => return Ok(None),
        };
        let Some(first) = rooms.first() else {
            return Ok(None);
        };
        let wanted: HashSet<&str> = rooms.iter().map(String::as_str).collect();
        let mut met = HashSet::new();
        let mut people: Vec<LastActive> = Vec::new();
        let mut read = 0;
        let mut stmt = self.conn.prepare(sql)?;
        let mut rows = stmt.query(params![NEWEST as i64, first])?;
        let mut enough = false;
        while let Some(row) = rows.next()? {
            read += 1;
            let ts = row.get::<_, i64>(2)? as u64;
            // Those of the same time are put in order by name below.
            if people.len() >= limit && people.last().is_none_or(|last| ts < last.ts) {
                enough = true;
                break;
            }
            let room_id: String = row.get(1)?;
            let user_id: String = row.get(0)?;
            if wanted.contains(room_id.as_str()) && met.insert(user_id.clone()) {
                people.push(LastActive {
                    user_id,
                    room_id,
                    ts,
                });
            }
        }
        if !enough && read == NEWEST {
            return Ok(None);
        }
        people.sort_by(|a, b| (b.ts, &a.user_id).cmp(&(a.ts, &b.user_id)));
        people.truncate(limit);
        Ok(Some(people))
    }

    /// See [`Op::People`]. The room is that of the latest: SQLite takes a
    /// bare column from the row `MAX` picked.
    fn people(
        &self,
        kind: SuggestKind,
        rooms: &[String],
        limit: Option<u32>,
    ) -> Result<Vec<LastActive>> {
        if let Some(limit) = limit
            && let Some(people) = self.people_among_newest(kind, rooms, limit as usize)?
        {
            return Ok(people);
        }
        let sql = match kind {
            _ if rooms.is_empty() => return Ok(Vec::new()),
            SuggestKind::Domains => return Ok(Vec::new()),
            SuggestKind::Senders => {
                "SELECT sender, room_id, MAX(ts) FROM messages WHERE room_id IN ({rooms}) \
                 GROUP BY sender ORDER BY MAX(ts) DESC, sender LIMIT ?"
            }
            SuggestKind::Mentioned => {
                "SELECT x.user_id, m.room_id, MAX(m.ts) FROM mentions x \
                 JOIN messages m ON m.id = x.message WHERE m.room_id IN ({rooms}) \
                 GROUP BY x.user_id ORDER BY MAX(m.ts) DESC, x.user_id LIMIT ?"
            }
            SuggestKind::ReactionSenders => {
                "SELECT sender, room_id, MAX(ts) FROM reactions WHERE room_id IN ({rooms}) \
                 GROUP BY sender ORDER BY MAX(ts) DESC, sender LIMIT ?"
            }
        };
        let sql = sql.replace("{rooms}", &placeholders(rooms.len()));
        let mut bind: Vec<Value> = rooms.iter().cloned().map(Value::Text).collect();
        bind.push(Value::Integer(limit.map_or(-1, i64::from)));
        let mut stmt = self.conn.prepare(&sql)?;
        stmt.query_map(params_from_iter(bind), |r| {
            Ok(LastActive {
                user_id: r.get(0)?,
                room_id: r.get(1)?,
                ts: r.get::<_, i64>(2)? as u64,
            })
        })?
        .collect()
    }

    /// The shortcodes matching `params` of what was reacted with in
    /// `rooms`: the table of all of them finds the candidates, the
    /// reactions in those rooms count them, and name them: the spelling is
    /// that of the latest of them (SQLite takes a bare column from the row
    /// `MAX` picked), never one used only elsewhere.
    fn emoji(&self, params: &EmojiParams, rooms: &[String]) -> Result<Vec<EmojiAlias>> {
        let query = params.query.trim().to_lowercase();
        if query.is_empty() || rooms.is_empty() {
            return Ok(Vec::new());
        }
        let sql = format!(
            "SELECT e.key, r.shortcode, COUNT(*), MAX(r.ts) FROM emoji e \
             JOIN reactions r ON r.key = e.key AND lower(r.shortcode) = e.shortcode_lc \
             WHERE e.shortcode_lc LIKE ? ESCAPE '\\' AND r.room_id IN ({}) \
             GROUP BY e.key, e.shortcode_lc \
             ORDER BY COUNT(*) DESC, MAX(r.ts) DESC, e.shortcode_lc LIMIT ?",
            placeholders(rooms.len())
        );
        let mut bind = vec![Value::Text(contains_pattern(&query))];
        bind.extend(rooms.iter().cloned().map(Value::Text));
        bind.push(Value::Integer(params.limit.clamp(1, 100) as i64));
        let mut stmt = self.conn.prepare(&sql)?;
        stmt.query_map(params_from_iter(bind), |r| {
            Ok(EmojiAlias {
                key: r.get(0)?,
                shortcode: r.get(1)?,
                uses: r.get::<_, i64>(2)? as u32,
                latest: r.get::<_, i64>(3)? as u64,
            })
        })?
        .collect()
    }

    /// Writes what the database holds in memory to its file and lets the
    /// file shrink where rows were deleted.
    pub fn tidy(&self) -> Result<()> {
        self.conn
            .execute_batch("PRAGMA incremental_vacuum; PRAGMA optimize;")
    }
}

/// The messages a word search finds, joined through the narrow index so
/// that a hit that is not wanted costs little; the word index goes first.
const FTS_FROM: &str = "fts CROSS JOIN messages m INDEXED BY messages_hits ON m.id = fts.rowid";

const MESSAGE_COLUMNS: &str = "m.id, m.event_id, m.room_id, m.sender, m.ts, m.event_type, \
     m.content, m.edited_by, m.original";

/// A message as a search reads it.
struct Row {
    id: i64,
    event_id: String,
    room_id: String,
    sender: String,
    ts: u64,
    event_type: String,
    content: String,
    edited_by: Option<String>,
    original: Option<String>,
}

impl Row {
    fn read(r: &rusqlite::Row<'_>) -> Result<Self> {
        Ok(Self {
            id: r.get(0)?,
            event_id: r.get(1)?,
            room_id: r.get(2)?,
            sender: r.get(3)?,
            ts: r.get::<_, i64>(4)? as u64,
            event_type: r.get(5)?,
            content: r.get(6)?,
            edited_by: r.get(7)?,
            original: r.get(8)?,
        })
    }

    fn hit(self, reactions: Vec<ReactionCount>) -> SearchHit {
        let mut content: Json = serde_json::from_str(&self.content).unwrap_or_else(|_| json!({}));
        // An edit's new content has no relations: the original's say what
        // it replies to and which thread it is in.
        if let Some(original) = self.original.as_deref()
            && let Ok(original) = serde_json::from_str::<Body>(original)
            && let Some(relation) = original.content.get("m.relates_to")
            && let Some(content) = content.as_object_mut()
        {
            content.insert("m.relates_to".to_owned(), relation.clone());
        }
        SearchHit {
            event: json!({
                "event_id": self.event_id,
                "room_id": self.room_id,
                "sender": self.sender,
                "origin_server_ts": self.ts,
                "type": self.event_type,
                "content": content,
            }),
            edited_by: self.edited_by,
            reactions,
            debug: None,
        }
    }
}

fn parse_cursor(cursor: &str) -> Option<(u64, i64)> {
    let rest = cursor.strip_prefix("t:")?;
    let (ts, id) = rest.split_once(':')?;
    Some((ts.parse().ok()?, id.parse().ok()?))
}

/// How many of the newest messages are looked through for who was active
/// last, before all of them are.
const NEWEST: usize = 2_000;

/// The bits of a message id below its timestamp: room for 4096 messages
/// in the same millisecond before one takes the next millisecond's.
const ID_SLOTS: u32 = 12;

/// A free id for a message sent at `ts`, in the order of the timestamps.
/// Timestamps past 2^51 ms (some 71,000 years) share the last ids.
fn message_id(tx: &Transaction<'_>, ts: u64) -> Result<i64> {
    let base = (ts.min((1 << (63 - ID_SLOTS)) - 1) << ID_SLOTS) as i64;
    let mut id: i64 = tx
        .prepare_cached(
            "SELECT COALESCE(MAX(id) + 1, ?1) FROM messages WHERE id >= ?1 AND id < ?1 + ?2",
        )?
        .query_row(params![base, 1i64 << ID_SLOTS], |r| r.get(0))?;
    let mut taken = tx.prepare_cached("SELECT EXISTS (SELECT 1 FROM messages WHERE id = ?1)")?;
    while taken.query_row([id], |r| r.get::<_, bool>(0))? {
        id += 1;
    }
    Ok(id)
}

fn sealed_row(r: &rusqlite::Row<'_>) -> Result<Sealed> {
    Ok(Sealed {
        event_id: r.get(0)?,
        room_id: r.get(1)?,
        session_id: r.get(2)?,
        ts: r.get::<_, i64>(3)? as u64,
        raw: r.get(4)?,
    })
}

fn ensure_room(tx: &Transaction<'_>, room_id: &str) -> Result<()> {
    tx.execute(
        "INSERT INTO rooms (room_id) VALUES (?1) ON CONFLICT DO NOTHING",
        [room_id],
    )?;
    Ok(())
}

/// A stretch to fetch for a room, from `token` (or its newest event) back
/// to its head. A picked room without a head records none: its walk back
/// has not begun, and begins at its newest event. A room not picked without
/// one is read back to when this device was made (`Job::Gap::live_only`),
/// with no event to stop at.
fn insert_gap(tx: &Transaction<'_>, room_id: &str, token: Option<&str>) -> Result<()> {
    ensure_room(tx, room_id)?;
    let (picked, head_event, head_ts): (bool, Option<String>, Option<i64>) = tx.query_row(
        "SELECT picked, head_event, head_ts FROM rooms WHERE room_id = ?1",
        [room_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let (stop_event, stop_ts) = match (head_event, head_ts) {
        (Some(event), Some(ts)) => (event, ts),
        _ if picked => return Ok(()),
        _ => (String::new(), 0),
    };
    // One stretch from the newest event back to a head covers every other,
    // and the same stretch asked for twice is one.
    let pending: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM gaps WHERE room_id = ?1 AND token IS ?2 \
         AND stop_event = ?3)",
        params![room_id, token, stop_event],
        |r| r.get(0),
    )?;
    if pending {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO gaps (room_id, token, stop_event, stop_ts) VALUES (?1, ?2, ?3, ?4)",
        params![room_id, token, stop_event, stop_ts],
    )?;
    Ok(())
}

/// Where the refusals in a row of a room's history are counted
/// (`Op::JobFailed`).
fn refused_key(room_id: &str) -> String {
    format!("refused:{room_id}")
}

/// Where the last page of a room's walk back started (`Progress::Back`).
fn back_from_key(room_id: &str) -> String {
    format!("back_from:{room_id}")
}

fn is_redacted(tx: &Transaction<'_>, room_id: &str, event_id: &str) -> Result<bool> {
    tx.prepare_cached(
        "SELECT EXISTS (SELECT 1 FROM redacted WHERE event_id = ?1 AND room_id = ?2)",
    )?
    .query_row([event_id, room_id], |r| r.get(0))
}

fn unseal(tx: &Transaction<'_>, room_id: &str, event_id: &str) -> Result<()> {
    // The room too: an event ID is the event's in one room only, and one
    // room's events never take another's sealed copy away.
    tx.prepare_cached("DELETE FROM sealed WHERE event_id = ?1 AND room_id = ?2")?
        .execute([event_id, room_id])?;
    Ok(())
}

/// Writes a message's body: its columns, mentions, domains and words.
fn write_body(tx: &Transaction<'_>, id: i64, body: &Body, replace: bool) -> Result<()> {
    if replace {
        tx.prepare_cached("DELETE FROM mentions WHERE message = ?1")?
            .execute([id])?;
        tx.prepare_cached("DELETE FROM domains WHERE message = ?1")?
            .execute([id])?;
    }
    let mut mention = tx.prepare_cached(
        "INSERT INTO mentions (message, user_id) VALUES (?1, ?2) ON CONFLICT DO NOTHING",
    )?;
    for user in &body.mentioned {
        mention.execute(params![id, user])?;
    }
    let mut domain = tx.prepare_cached(
        "INSERT INTO domains (message, domain) VALUES (?1, ?2) ON CONFLICT DO NOTHING",
    )?;
    for d in &body.domains {
        domain.execute(params![id, d])?;
    }
    tx.prepare_cached("INSERT INTO fts (rowid, text) VALUES (?1, ?2)")?
        .execute(params![id, text::normalize(&body.text)])?;
    Ok(())
}

/// The room a change is about.
fn change_room(change: &Change) -> &str {
    match change {
        Change::Message(m) => &m.room_id,
        Change::Reaction(r) => &r.room_id,
        Change::Edit(e) => &e.room_id,
        Change::Redaction { room_id, .. } => room_id,
        Change::Sealed(s) => &s.room_id,
        Change::Unsealed { room_id, .. } => room_id,
    }
}

/// Whether the account left the room (`Op::Leave`).
fn is_closed(tx: &Transaction<'_>, room_id: &str) -> Result<bool> {
    tx.prepare_cached("SELECT EXISTS (SELECT 1 FROM closed WHERE room_id = ?1)")?
        .query_row([room_id], |r| r.get(0))
}

/// Takes the message `id`'s words out of the word index, before its row
/// changes. They must be the words it was given (`write_body`), which the
/// row's text gives again.
fn unindex(tx: &Transaction<'_>, id: i64) -> Result<()> {
    let text: Option<String> = tx
        .prepare_cached("SELECT text FROM messages WHERE id = ?1")?
        .query_row([id], |r| r.get(0))
        .optional()?;
    if let Some(text) = text {
        tx.prepare_cached("INSERT INTO fts (fts, rowid, text) VALUES ('delete', ?1, ?2)")?
            .execute(params![id, text::normalize(&text)])?;
    }
    Ok(())
}

/// Keeps the room's count and the times of its first and last message.
fn count_in(tx: &Transaction<'_>, room_id: &str, ts: u64) -> Result<()> {
    ensure_room(tx, room_id)?;
    tx.prepare_cached(
        "UPDATE rooms SET messages = messages + 1, \
         oldest = MIN(COALESCE(oldest, ?2), ?2), newest = MAX(COALESCE(newest, ?2), ?2) \
         WHERE room_id = ?1",
    )?
    .execute(params![room_id, ts as i64])?;
    Ok(())
}

fn count_out(tx: &Transaction<'_>, room_id: &str) -> Result<()> {
    tx.prepare_cached(
        "UPDATE rooms SET messages = MAX(messages - 1, 0), \
         oldest = (SELECT MIN(ts) FROM messages WHERE room_id = ?1), \
         newest = (SELECT MAX(ts) FROM messages WHERE room_id = ?1) WHERE room_id = ?1",
    )?
    .execute([room_id])?;
    Ok(())
}

/// What an index of schema 7 lacks: the forget not confirmed yet, and the
/// invalidations applied.
fn add_invalidations(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch("ALTER TABLE closed ADD COLUMN forgotten INTEGER NOT NULL DEFAULT 0;")?;
    tx.execute_batch(INVALIDATED_SQL)?;
    // A choice already made is not the first one: text received before the
    // next change of it counts only under it.
    let settled: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM meta WHERE key = 'enabled')",
        [],
        |r| r.get(0),
    )?;
    if settled && number_in(tx, CHOICE)? == 0 {
        set_meta_in(tx, CHOICE, "1")?;
    }
    Ok(())
}

/// The edit that counts for a message: the latest by its sender, but none
/// known not to have come encrypted where the message is known to have
/// (`encrypted`).
fn latest_edit(
    tx: &Transaction<'_>,
    room_id: &str,
    target: &str,
    sender: &str,
    encrypted: Option<bool>,
) -> Result<Option<Edit>> {
    tx.prepare_cached(
        "SELECT event_id, room_id, ts, body, came_encrypted FROM edits WHERE target = ?1 \
         AND sender = ?2 AND room_id = ?3 AND NOT (?4 IS 1 AND came_encrypted IS 0) \
         ORDER BY ts DESC, event_id DESC LIMIT 1",
    )?
    .query_row(params![target, sender, room_id, encrypted], |r| {
        let body: String = r.get(3)?;
        Ok(Edit {
            event_id: r.get(0)?,
            room_id: r.get(1)?,
            target: target.to_owned(),
            sender: sender.to_owned(),
            ts: r.get::<_, i64>(2)? as u64,
            body: serde_json::from_str(&body).unwrap_or_default(),
            came_encrypted: r.get(4)?,
        })
    })
    .optional()
}

fn add_message(tx: &Transaction<'_>, message: &Message) -> Result<()> {
    unseal(tx, &message.room_id, &message.event_id)?;
    if is_redacted(tx, &message.room_id, &message.event_id)? {
        return Ok(());
    }
    let known: bool = tx
        .prepare_cached("SELECT EXISTS (SELECT 1 FROM messages WHERE event_id = ?1)")?
        .query_row([&message.event_id], |r| r.get(0))?;
    if known {
        return Ok(());
    }
    let edit = latest_edit(
        tx,
        &message.room_id,
        &message.event_id,
        &message.sender,
        message.came_encrypted,
    )?;
    let (body, original, edited_by, edited_ts) = match &edit {
        Some(edit) => (
            &edit.body,
            Some(to_json(&message.body)),
            Some(edit.event_id.clone()),
            Some(edit.ts as i64),
        ),
        None => (&message.body, None, None, None),
    };
    let id = message_id(tx, message.ts)?;
    tx.prepare_cached(
        "INSERT INTO messages (event_id, room_id, sender, ts, event_type, kind, msgtype, \
         thread_root, reply_to, content, text, mentions_me, mentions_room, has_url, \
         edited_by, edited_ts, original, id, came_encrypted) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, \
         ?18, ?19)",
    )?
    .execute(params![
        message.event_id,
        message.room_id,
        message.sender,
        message.ts as i64,
        message.event_type,
        kind_code(message.kind),
        body.msgtype,
        message.thread_root,
        message.reply_to,
        to_json(&body.content),
        body.text,
        body.mentions_me,
        body.mentions_room,
        body.has_url,
        edited_by,
        edited_ts,
        original,
        id,
        message.came_encrypted,
    ])?;
    write_body(tx, id, body, false)?;
    count_in(tx, &message.room_id, message.ts)
}

/// Shows `body` for the message `id`.
fn show_body(
    tx: &Transaction<'_>,
    id: i64,
    body: &Body,
    edited_by: Option<&str>,
    edited_ts: Option<u64>,
) -> Result<()> {
    unindex(tx, id)?;
    tx.prepare_cached(
        "UPDATE messages SET msgtype = ?2, content = ?3, text = ?4, mentions_me = ?5, \
         mentions_room = ?6, has_url = ?7, edited_by = ?8, edited_ts = ?9 WHERE id = ?1",
    )?
    .execute(params![
        id,
        body.msgtype,
        to_json(&body.content),
        body.text,
        body.mentions_me,
        body.mentions_room,
        body.has_url,
        edited_by,
        edited_ts.map(|t| t as i64),
    ])?;
    write_body(tx, id, body, true)
}

/// The message an edit or reaction is for: its row, sender and what it
/// showed before any edit.
struct Target {
    id: i64,
    sender: String,
    edited_by: Option<String>,
    edited_ts: Option<u64>,
    /// The body before any edit, JSON; `None` while unedited.
    original: Option<String>,
    came_encrypted: Option<bool>,
}

/// The message `event_id` of `room_id`: a relation counts only within its
/// room.
fn target(tx: &Transaction<'_>, room_id: &str, event_id: &str) -> Result<Option<Target>> {
    tx.prepare_cached(
        "SELECT id, sender, edited_by, edited_ts, original, came_encrypted FROM messages \
         WHERE event_id = ?1 AND room_id = ?2",
    )?
    .query_row([event_id, room_id], |r| {
        Ok(Target {
            id: r.get(0)?,
            sender: r.get(1)?,
            edited_by: r.get(2)?,
            edited_ts: r.get::<_, Option<i64>>(3)?.map(|t| t as u64),
            original: r.get(4)?,
            came_encrypted: r.get(5)?,
        })
    })
    .optional()
}

/// The body a message shows unedited.
fn current_body(tx: &Transaction<'_>, id: i64) -> Result<Body> {
    tx.query_row(
        "SELECT msgtype, content, text, mentions_me, mentions_room, has_url FROM messages \
         WHERE id = ?1",
        [id],
        |r| {
            let content: String = r.get(1)?;
            Ok(Body {
                msgtype: r.get(0)?,
                content: serde_json::from_str(&content).unwrap_or_else(|_| json!({})),
                text: r.get(2)?,
                mentions_me: r.get(3)?,
                mentions_room: r.get(4)?,
                has_url: r.get(5)?,
                mentioned: Vec::new(),
                domains: Vec::new(),
            })
        },
    )
    .and_then(|mut body| {
        body.mentioned = tx
            .prepare_cached("SELECT user_id FROM mentions WHERE message = ?1")?
            .query_map([id], |r| r.get(0))?
            .collect::<Result<_>>()?;
        body.domains = tx
            .prepare_cached("SELECT domain FROM domains WHERE message = ?1")?
            .query_map([id], |r| r.get(0))?
            .collect::<Result<_>>()?;
        Ok(body)
    })
}

fn add_edit(tx: &Transaction<'_>, edit: &Edit) -> Result<()> {
    unseal(tx, &edit.room_id, &edit.event_id)?;
    // An edit of a message taken back is never shown, nor kept.
    if is_redacted(tx, &edit.room_id, &edit.event_id)?
        || is_redacted(tx, &edit.room_id, &edit.target)?
    {
        return Ok(());
    }
    let inserted = tx
        .prepare_cached(
            "INSERT INTO edits (event_id, room_id, target, sender, ts, body, came_encrypted) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT DO NOTHING",
        )?
        .execute(params![
            edit.event_id,
            edit.room_id,
            edit.target,
            edit.sender,
            edit.ts as i64,
            to_json(&edit.body),
            edit.came_encrypted,
        ])?;
    if inserted == 0 {
        return Ok(());
    }
    let Some(target) = target(tx, &edit.room_id, &edit.target)? else {
        // Applied when the message arrives.
        return Ok(());
    };
    if target.sender != edit.sender
        || (target.came_encrypted == Some(true) && edit.came_encrypted == Some(false))
    {
        return Ok(());
    }
    let newer = match (&target.edited_by, target.edited_ts) {
        (Some(by), Some(ts)) => (edit.ts, edit.event_id.as_str()) > (ts, by.as_str()),
        _ => true,
    };
    if !newer {
        return Ok(());
    }
    if target.original.is_none() {
        let original = to_json(&current_body(tx, target.id)?);
        tx.execute(
            "UPDATE messages SET original = ?2 WHERE id = ?1",
            params![target.id, original],
        )?;
    }
    show_body(
        tx,
        target.id,
        &edit.body,
        Some(&edit.event_id),
        Some(edit.ts),
    )
}

fn add_reaction(tx: &Transaction<'_>, reaction: &Reaction) -> Result<()> {
    unseal(tx, &reaction.room_id, &reaction.event_id)?;
    if is_redacted(tx, &reaction.room_id, &reaction.event_id)?
        || is_redacted(tx, &reaction.room_id, &reaction.target)?
    {
        return Ok(());
    }
    let inserted = tx
        .prepare_cached(
            "INSERT INTO reactions (event_id, room_id, target, sender, ts, key, shortcode) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT DO NOTHING",
        )?
        .execute(params![
            reaction.event_id,
            reaction.room_id,
            reaction.target,
            reaction.sender,
            reaction.ts as i64,
            reaction.key,
            reaction.shortcode,
        ])?;
    if inserted == 1
        && reaction.key.starts_with("mxc://")
        && let Some(shortcode) = reaction.shortcode.as_deref()
    {
        tx.prepare_cached(
            "INSERT INTO emoji (key, shortcode_lc, shortcode, uses, latest) \
             VALUES (?1, ?2, ?3, 1, ?4) ON CONFLICT (key, shortcode_lc) DO UPDATE SET \
             uses = uses + 1, latest = MAX(latest, excluded.latest), \
             shortcode = CASE WHEN excluded.latest >= latest THEN excluded.shortcode \
             ELSE shortcode END",
        )?
        .execute(params![
            reaction.key,
            shortcode.to_lowercase(),
            shortcode,
            reaction.ts as i64
        ])?;
    }
    Ok(())
}

fn remove_reaction(tx: &Transaction<'_>, room_id: &str, event_id: &str) -> Result<()> {
    let gone: Option<(String, Option<String>)> = tx
        .prepare_cached(
            "DELETE FROM reactions WHERE event_id = ?1 AND room_id = ?2 \
             RETURNING key, shortcode",
        )?
        .query_row([event_id, room_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    if let Some((key, Some(shortcode))) = gone {
        let lc = shortcode.to_lowercase();
        tx.execute(
            "UPDATE emoji SET uses = uses - 1 WHERE key = ?1 AND shortcode_lc = ?2",
            [&key, &lc],
        )?;
        tx.execute(
            "DELETE FROM emoji WHERE key = ?1 AND shortcode_lc = ?2 AND uses <= 0",
            [&key, &lc],
        )?;
    }
    Ok(())
}

fn rebuild_emoji(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "DELETE FROM emoji;
         INSERT INTO emoji (key, shortcode_lc, shortcode, uses, latest)
         SELECT key, lower(shortcode), shortcode, COUNT(*), MAX(ts) FROM reactions
         WHERE shortcode IS NOT NULL AND key LIKE 'mxc://%' GROUP BY key, lower(shortcode);",
    )
}

fn add_sealed(tx: &Transaction<'_>, sealed: &Sealed) -> Result<()> {
    if is_redacted(tx, &sealed.room_id, &sealed.event_id)? {
        return Ok(());
    }
    let known: bool = tx
        .prepare_cached(
            "SELECT EXISTS (SELECT 1 FROM messages WHERE event_id = ?1) \
             OR EXISTS (SELECT 1 FROM reactions WHERE event_id = ?1) \
             OR EXISTS (SELECT 1 FROM edits WHERE event_id = ?1)",
        )?
        .query_row([&sealed.event_id], |r| r.get(0))?;
    if known {
        return Ok(());
    }
    ensure_room(tx, &sealed.room_id)?;
    tx.prepare_cached(&format!(
        "INSERT INTO sealed (event_id, room_id, session_id, ts, raw, stored) \
             VALUES (?1, ?2, ?3, ?4, ?5, {}) ON CONFLICT DO NOTHING",
        now_ms()
    ))?
    .execute(params![
        sealed.event_id,
        sealed.room_id,
        sealed.session_id,
        sealed.ts as i64,
        sealed.raw
    ])?;
    Ok(())
}

/// Applies a redaction, and answers whether it removed anything: a
/// redaction of what the index never had, or had removed already, leaves
/// nothing to scrub (`Index::scrub`).
/// Gives a new connection SQLCipher's key, before anything else is read,
/// and makes sure the key is taken: SQLite that is not SQLCipher lets the
/// statement be and would keep the index in the clear.
fn apply_key(conn: &Connection, key: &[u8; 32]) -> Result<()> {
    let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
    conn.execute_batch(&format!("PRAGMA key = \"x'{hex}'\";"))?;
    let version: Option<String> = conn
        .query_row("PRAGMA cipher_version", [], |r| r.get(0))
        .ok();
    if version.is_none_or(|v| v.is_empty()) {
        return Err(Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_MISUSE),
            Some("this build of SQLite cannot encrypt the search index".to_owned()),
        ));
    }
    Ok(())
}

/// Refuses an index a newer version of the app wrote: this one cannot read
/// it, and leaves it as it is.
fn refuse_newer(conn: &Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version > SCHEMA {
        return Err(Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
            Some(format!(
                "the search index was {} (schema {version})",
                crate::NEWER
            )),
        ));
    }
    Ok(())
}

/// Names the failure to open a file that SQLite says it cannot read
/// (`crate::UNREADABLE`): one that is not a database, or not one the key
/// given opens, or a damaged one. Every other failure is left as it is.
fn unreadable(error: Error) -> Error {
    match error {
        Error::SqliteFailure(failure, said)
            if matches!(
                failure.code,
                rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt
            ) =>
        {
            let said = said.unwrap_or_else(|| failure.to_string());
            Error::SqliteFailure(failure, Some(format!("{}: {said}", crate::UNREADABLE)))
        }
        error => error,
    }
}

/// Marks that deleted text waits to be written out of the files.
const SCRUB_PENDING: &str = "scrub_pending";
/// The account's choice to index, as a number (`Op::Choice`).
const CHOICE: &str = "choice_epoch";

fn meta_in(conn: &Connection, key: &str) -> Result<Option<String>> {
    conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
        .optional()
}

fn set_meta_in(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [key, value],
    )?;
    Ok(())
}

fn number_in(conn: &Connection, key: &str) -> Result<u64> {
    Ok(meta_in(conn, key)?
        .and_then(|value| value.parse().ok())
        .unwrap_or(0))
}

/// The number after the counter `key`, which stays within what SQLite
/// stores as an integer.
fn next_in(conn: &Connection, key: &str) -> Result<u64> {
    number_in(conn, key)?
        .checked_add(1)
        .filter(|next| *next <= i64::MAX as u64)
        .ok_or(Error::IntegralValueOutOfRange(0, i64::MAX))
}

/// Records, with the deletion it belongs to, that the files still hold
/// deleted text (`Index::finish_removal`). Which results stay true is the
/// backend's to count (`IndexState::stamp`), not the file's: a file
/// made again would count from zero.
fn mark_removed(conn: &Connection) -> Result<()> {
    set_meta_in(conn, SCRUB_PENDING, "1")
}

/// Makes a cut (`Op::Cuts`) for `room`, or for every room, with the
/// deletion it belongs to, and answers its number.
fn cut_in(conn: &Connection, room: Option<&str>) -> Result<u64> {
    let seq = next_in(conn, "cut_seq")?;
    set_meta_in(conn, "cut_seq", &seq.to_string())?;
    mark_removed(conn)?;
    match room {
        Some(room) => {
            conn.execute(
                "INSERT INTO cuts (room_id, seq) VALUES (?1, ?2) \
                 ON CONFLICT (room_id) DO UPDATE SET seq = excluded.seq",
                params![room, seq as i64],
            )?;
        }
        None => set_meta_in(conn, "reset_seq", &seq.to_string())?,
    }
    Ok(seq)
}

/// Deletes what the index has of `room_id`, and with `tombstones` what it
/// knows redacted there too.
fn purge(tx: &Transaction<'_>, room_id: &str, tombstones: bool) -> Result<()> {
    {
        let mut ids = tx.prepare("SELECT id FROM messages WHERE room_id = ?1")?;
        let ids: Vec<i64> = ids
            .query_map([room_id], |r| r.get(0))?
            .collect::<Result<_>>()?;
        // The rewrite costs about two microseconds for every message
        // in the index, a delete one by one about a millisecond. For a
        // room that is most of the index, making the word index again
        // from what stays costs less than either.
        let total: i64 = tx.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))?;
        let rebuild = ids.len() >= BULK_FORGET && ids.len() * 2 >= total as usize;
        let bulk = !rebuild && ids.len() >= BULK_FORGET.max(total as usize / 500);
        if rebuild {
            // All of the word index goes (`secure_delete` zeroes its
            // pages), and what stays is written to it again.
            tx.execute("INSERT INTO fts (fts) VALUES ('delete-all')", [])?;
            tx.execute(
                "DELETE FROM mentions WHERE message IN \
                 (SELECT id FROM messages WHERE room_id = ?1)",
                [room_id],
            )?;
            tx.execute(
                "DELETE FROM domains WHERE message IN \
                 (SELECT id FROM messages WHERE room_id = ?1)",
                [room_id],
            )?;
            let mut kept = tx.prepare("SELECT id, text FROM messages WHERE room_id <> ?1")?;
            let mut put = tx.prepare("INSERT INTO fts (rowid, text) VALUES (?1, ?2)")?;
            let rows = kept.query_map([room_id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?))
            })?;
            for row in rows {
                if let (id, Some(text)) = row? {
                    put.execute(params![id, text::normalize(&text)])?;
                }
            }
        } else {
            if bulk {
                // Deletes are recorded as markers, and the rewrite below
                // merges the whole word index into one segment without
                // the deleted entries; `secure_delete` zeroes the old one.
                tx.execute(
                    "INSERT INTO fts (fts, rank) VALUES ('secure-delete', 0)",
                    [],
                )?;
            }
            let mut mentions = tx.prepare_cached("DELETE FROM mentions WHERE message = ?1")?;
            let mut domains = tx.prepare_cached("DELETE FROM domains WHERE message = ?1")?;
            for id in ids {
                unindex(tx, id)?;
                mentions.execute([id])?;
                domains.execute([id])?;
            }
            if bulk {
                tx.execute("INSERT INTO fts (fts) VALUES ('optimize')", [])?;
                tx.execute(
                    "INSERT INTO fts (fts, rank) VALUES ('secure-delete', 1)",
                    [],
                )?;
            }
        }
    }
    for table in ["messages", "reactions", "edits", "sealed", "gaps", "rooms"] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE room_id = ?1"),
            [room_id],
        )?;
    }
    if tombstones {
        tx.execute("DELETE FROM redacted WHERE room_id = ?1", [room_id])?;
    }
    tx.execute("DELETE FROM meta WHERE key = ?1", [refused_key(room_id)])?;
    tx.execute("DELETE FROM meta WHERE key = ?1", [back_from_key(room_id)])?;
    rebuild_emoji(tx)?;
    Ok(())
}

fn redact(tx: &Transaction<'_>, room_id: &str, event_id: &str) -> Result<bool> {
    tx.prepare_cached(
        "INSERT INTO redacted (event_id, room_id) VALUES (?1, ?2) ON CONFLICT DO NOTHING",
    )?
    .execute([event_id, room_id])?;
    let before = tx.total_changes();
    remove_redacted(tx, room_id, event_id)?;
    Ok(tx.total_changes() > before)
}

/// What a redaction removes, its tombstone aside.
fn remove_redacted(tx: &Transaction<'_>, room_id: &str, event_id: &str) -> Result<()> {
    unseal(tx, room_id, event_id)?;
    // A message: it goes with its reactions and edits.
    if let Some(message) = target(tx, room_id, event_id)? {
        unindex(tx, message.id)?;
        tx.execute("DELETE FROM mentions WHERE message = ?1", [message.id])?;
        tx.execute("DELETE FROM domains WHERE message = ?1", [message.id])?;
        let room: String = tx.query_row(
            "DELETE FROM messages WHERE id = ?1 RETURNING room_id",
            [message.id],
            |r| r.get(0),
        )?;
        count_out(tx, &room)?;
        let reactions: Vec<String> = tx
            .prepare_cached("SELECT event_id FROM reactions WHERE target = ?1 AND room_id = ?2")?
            .query_map([event_id, room_id], |r| r.get(0))?
            .collect::<Result<_>>()?;
        for reaction in reactions {
            remove_reaction(tx, room_id, &reaction)?;
        }
        tx.execute(
            "DELETE FROM edits WHERE target = ?1 AND room_id = ?2",
            [event_id, room_id],
        )?;
        return Ok(());
    }
    // What was kept of edits and reactions to it before it arrived goes.
    tx.execute(
        "DELETE FROM edits WHERE target = ?1 AND room_id = ?2",
        [event_id, room_id],
    )?;
    let early: Vec<String> = tx
        .prepare_cached("SELECT event_id FROM reactions WHERE target = ?1 AND room_id = ?2")?
        .query_map([event_id, room_id], |r| r.get(0))?
        .collect::<Result<_>>()?;
    for reaction in early {
        remove_reaction(tx, room_id, &reaction)?;
    }
    remove_reaction(tx, room_id, event_id)?;
    // An edit: its message shows the edit before it, or what it said first.
    let edit: Option<(String, String)> = tx
        .query_row(
            "DELETE FROM edits WHERE event_id = ?1 AND room_id = ?2 RETURNING target, sender",
            [event_id, room_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((target_id, sender)) = edit
        && let Some(message) = target(tx, room_id, &target_id)?
        && message.edited_by.as_deref() == Some(event_id)
    {
        match latest_edit(tx, room_id, &target_id, &sender, message.came_encrypted)? {
            Some(previous) => show_body(
                tx,
                message.id,
                &previous.body,
                Some(&previous.event_id),
                Some(previous.ts),
            )?,
            None => {
                let original: Body = message
                    .original
                    .as_deref()
                    .and_then(|o| serde_json::from_str(o).ok())
                    .unwrap_or_default();
                show_body(tx, message.id, &original, None, None)?;
                tx.execute(
                    "UPDATE messages SET original = NULL WHERE id = ?1",
                    [message.id],
                )?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
