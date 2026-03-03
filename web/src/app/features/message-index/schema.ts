export const SCHEMA_VERSION = 2;

export const CREATE_ROOMS_TABLE = `
  CREATE TABLE IF NOT EXISTS rooms (
    room_id TEXT PRIMARY KEY,
    backfetch_enabled INTEGER DEFAULT 0,
    backward_token TEXT,
    is_backward_complete INTEGER DEFAULT 0,
    sync_head_event_id TEXT,
    newest_indexed_ts INTEGER,
    oldest_indexed_ts INTEGER,
    event_count INTEGER DEFAULT 0
  );
`;

export const CREATE_MESSAGES_TABLE = `
  CREATE TABLE IF NOT EXISTS messages (
    event_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    origin_server_ts INTEGER NOT NULL,
    type TEXT NOT NULL,
    msgtype TEXT,
    body TEXT,
    formatted_body TEXT,
    mentions_room INTEGER DEFAULT 0,
    mentions_user INTEGER DEFAULT 0,
    mention_user_ids TEXT,
    thread_root_id TEXT,
    reply_to_event_id TEXT,
    relation_type TEXT,
    FOREIGN KEY (room_id) REFERENCES rooms(room_id)
  );
`;

export const CREATE_FTS_TABLE = `
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    body,
    content='messages',
    content_rowid=rowid,
    tokenize='unicode61'
  );
`;

// Each trigger must be executed as its own statement
export const CREATE_FTS_TRIGGER_INSERT = `
  CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, body) VALUES (new.rowid, new.body);
  END;
`;

export const CREATE_FTS_TRIGGER_DELETE = `
  CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  END;
`;

export const CREATE_FTS_TRIGGER_UPDATE = `
  CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF body ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
    INSERT INTO messages_fts(rowid, body) VALUES (new.rowid, new.body);
  END;
`;

export const CREATE_INDEX_ROOM_TS = `
  CREATE INDEX IF NOT EXISTS idx_messages_room_ts ON messages(room_id, origin_server_ts DESC);
`;

export const CREATE_INDEX_MENTIONS = `
  CREATE INDEX IF NOT EXISTS idx_messages_mentions ON messages(room_id, mentions_user) WHERE mentions_user = 1;
`;

export const CREATE_INDEX_SENDER = `
  CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(room_id, sender);
`;

export const CREATE_INDEX_THREAD = `
  CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_root_id) WHERE thread_root_id IS NOT NULL;
`;

export const CREATE_META_TABLE = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
  );
`;

export const CREATE_BACKFILL_JOBS_TABLE = `
  CREATE TABLE IF NOT EXISTS backfill_jobs (
    job_id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('main', 'gap')),
    status TEXT NOT NULL CHECK(status IN (
      'pending',
      'running',
      'paused',
      'blocked_keys',
      'blocked_retry',
      'completed',
      'failed'
    )),
    from_event_id TEXT,
    to_event_id TEXT,
    resume_token TEXT,
    retry_at INTEGER,
    failure_count INTEGER DEFAULT 0,
    processed_event_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(room_id)
  );
`;

export const CREATE_INDEX_BACKFILL_ROOM_STATUS = `
  CREATE INDEX IF NOT EXISTS idx_backfill_room_status
  ON backfill_jobs(room_id, status, retry_at, updated_at DESC);
`;

export const CREATE_INDEX_BACKFILL_UNIQUE_MAIN = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_backfill_unique_main
  ON backfill_jobs(room_id, kind)
  WHERE kind = 'main';
`;

export const CREATE_INDEX_BACKFILL_GAP_ACTIVE = `
  CREATE INDEX IF NOT EXISTS idx_backfill_gap_active
  ON backfill_jobs(room_id, kind, status)
  WHERE kind = 'gap' AND status IN ('pending', 'running', 'paused', 'blocked_keys', 'blocked_retry');
`;

export const ALL_SCHEMA_SQL = [
  CREATE_ROOMS_TABLE,
  CREATE_MESSAGES_TABLE,
  CREATE_FTS_TABLE,
  CREATE_FTS_TRIGGER_INSERT,
  CREATE_FTS_TRIGGER_DELETE,
  CREATE_FTS_TRIGGER_UPDATE,
  CREATE_INDEX_ROOM_TS,
  CREATE_INDEX_MENTIONS,
  CREATE_INDEX_SENDER,
  CREATE_INDEX_THREAD,
  CREATE_META_TABLE,
  CREATE_BACKFILL_JOBS_TABLE,
  CREATE_INDEX_BACKFILL_ROOM_STATUS,
  CREATE_INDEX_BACKFILL_UNIQUE_MAIN,
  CREATE_INDEX_BACKFILL_GAP_ACTIVE,
];
