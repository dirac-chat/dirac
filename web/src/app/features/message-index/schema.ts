export const SCHEMA_VERSION = 10;

export const CREATE_ROOMS_TABLE = `
  CREATE TABLE IF NOT EXISTS rooms (
    room_id TEXT PRIMARY KEY,
    backfetch_enabled INTEGER NOT NULL DEFAULT 0,
    backward_token TEXT,
    is_backward_complete INTEGER NOT NULL DEFAULT 0,
    sync_head_event_id TEXT,
    newest_indexed_ts INTEGER,
    oldest_indexed_ts INTEGER,
    event_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

export const CREATE_EVENTS_TABLE = `
  CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    origin_server_ts INTEGER NOT NULL,
    type TEXT NOT NULL,
    msgtype TEXT,
    content_kind TEXT NOT NULL CHECK(content_kind IN ('message', 'sticker', 'poll')),
    search_text TEXT,
    body TEXT,
    formatted_body TEXT,
    effective_content_json TEXT NOT NULL,
    mentions_room INTEGER NOT NULL DEFAULT 0,
    mentions_user INTEGER NOT NULL DEFAULT 0,
    thread_root_id TEXT,
    reply_to_event_id TEXT,
    relation_type TEXT,
    has_url INTEGER NOT NULL DEFAULT 0,
    has_media INTEGER NOT NULL DEFAULT 0,
    has_attachment INTEGER NOT NULL DEFAULT 0,
    has_poll INTEGER NOT NULL DEFAULT 0,
    has_sticker INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(room_id)
  );
`;

export const CREATE_EVENT_MENTIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS event_mentions (
    event_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    mentioned_user_id TEXT NOT NULL,
    PRIMARY KEY (event_id, mentioned_user_id),
    FOREIGN KEY (event_id) REFERENCES events(event_id),
    FOREIGN KEY (room_id) REFERENCES rooms(room_id)
  );
`;

export const CREATE_EVENT_URLS_TABLE = `
  CREATE TABLE IF NOT EXISTS event_urls (
    event_id TEXT NOT NULL,
    url TEXT NOT NULL,
    url_domain TEXT,
    PRIMARY KEY (event_id, url),
    FOREIGN KEY (event_id) REFERENCES events(event_id)
  );
`;

export const CREATE_EVENT_MEDIA_TABLE = `
  CREATE TABLE IF NOT EXISTS event_media (
    event_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    media_kind TEXT NOT NULL CHECK(media_kind IN ('image', 'video', 'audio', 'file', 'sticker')),
    body TEXT,
    filename TEXT,
    mime_type TEXT,
    size INTEGER,
    width INTEGER,
    height INTEGER,
    duration INTEGER,
    mxc_url TEXT,
    encrypted_file_json TEXT,
    thumbnail_mxc_url TEXT,
    thumbnail_file_json TEXT,
    thumbnail_info_json TEXT,
    blurhash TEXT,
    spoiler INTEGER NOT NULL DEFAULT 0,
    spoiler_reason TEXT,
    FOREIGN KEY (event_id) REFERENCES events(event_id),
    FOREIGN KEY (room_id) REFERENCES rooms(room_id)
  );
`;

export const CREATE_EVENT_POLLS_TABLE = `
  CREATE TABLE IF NOT EXISTS event_polls (
    event_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    question TEXT NOT NULL,
    answers_json TEXT NOT NULL,
    max_selections INTEGER,
    poll_kind TEXT,
    is_undisclosed INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (event_id) REFERENCES events(event_id),
    FOREIGN KEY (room_id) REFERENCES rooms(room_id)
  );
`;

export const CREATE_EVENT_REACTIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS event_reactions (
    reaction_event_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    target_event_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    origin_server_ts INTEGER NOT NULL,
    reaction_kind TEXT NOT NULL CHECK(reaction_kind IN ('unicode', 'custom')),
    reaction_canonical_key TEXT NOT NULL,
    reaction_unicode TEXT,
    reaction_mxc_url TEXT,
    FOREIGN KEY (room_id) REFERENCES rooms(room_id)
  );
`;

export const CREATE_EVENT_REACTION_SUMMARY_TABLE = `
  CREATE TABLE IF NOT EXISTS event_reaction_summary (
    target_event_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    reaction_kind TEXT NOT NULL CHECK(reaction_kind IN ('unicode', 'custom')),
    reaction_canonical_key TEXT NOT NULL,
    reaction_unicode TEXT,
    reaction_mxc_url TEXT,
    count INTEGER NOT NULL,
    latest_ts INTEGER NOT NULL,
    PRIMARY KEY (target_event_id, reaction_canonical_key),
    FOREIGN KEY (room_id) REFERENCES rooms(room_id)
  );
`;

export const CREATE_CUSTOM_EMOJI_ALIASES_TABLE = `
  CREATE TABLE IF NOT EXISTS custom_emoji_aliases (
    reaction_mxc_url TEXT NOT NULL,
    shortcode TEXT NOT NULL,
    shortcode_lc TEXT NOT NULL,
    usage_count INTEGER NOT NULL,
    last_seen_ts INTEGER NOT NULL,
    PRIMARY KEY (reaction_mxc_url, shortcode_lc)
  );
`;

export const CREATE_FTS_TABLE = `
  CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
    search_text,
    content='events',
    content_rowid=rowid,
    tokenize='unicode61 remove_diacritics 2'
  );
`;

export const CREATE_FTS_TRIGGER_INSERT = `
  CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
    INSERT INTO events_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
  END;
`;

export const CREATE_FTS_TRIGGER_DELETE = `
  CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
    INSERT INTO events_fts(events_fts, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
  END;
`;

export const CREATE_FTS_TRIGGER_UPDATE = `
  CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE OF search_text ON events BEGIN
    INSERT INTO events_fts(events_fts, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
    INSERT INTO events_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
  END;
`;

export const CREATE_INDEX_EVENTS_ROOM_TS = `
  CREATE INDEX IF NOT EXISTS idx_events_room_ts ON events(room_id, origin_server_ts DESC);
`;

export const CREATE_INDEX_EVENTS_SENDER = `
  CREATE INDEX IF NOT EXISTS idx_events_sender ON events(room_id, sender, origin_server_ts DESC);
`;

export const CREATE_INDEX_EVENTS_MENTIONS = `
  CREATE INDEX IF NOT EXISTS idx_events_mentions ON events(room_id, mentions_user) WHERE mentions_user = 1;
`;
export const CREATE_INDEX_EVENTS_MENTIONS_TS_ID = `
  CREATE INDEX IF NOT EXISTS idx_events_mentions_ts_id ON events(room_id, origin_server_ts DESC, event_id DESC)
  WHERE mentions_user = 1;
`;

export const CREATE_INDEX_EVENTS_THREAD = `
  CREATE INDEX IF NOT EXISTS idx_events_thread ON events(thread_root_id) WHERE thread_root_id IS NOT NULL;
`;

export const CREATE_INDEX_EVENTS_REPLY = `
  CREATE INDEX IF NOT EXISTS idx_events_reply ON events(reply_to_event_id) WHERE reply_to_event_id IS NOT NULL;
`;

export const CREATE_INDEX_EVENTS_HAS_URL = `
  CREATE INDEX IF NOT EXISTS idx_events_has_url ON events(room_id, has_url) WHERE has_url = 1;
`;

export const CREATE_INDEX_EVENT_MENTIONS = `
  CREATE INDEX IF NOT EXISTS idx_event_mentions_room_user ON event_mentions(room_id, mentioned_user_id, event_id);
`;

export const CREATE_INDEX_EVENT_URLS = `
  CREATE INDEX IF NOT EXISTS idx_event_urls_domain ON event_urls(url_domain, event_id);
`;

export const CREATE_INDEX_EVENT_MEDIA = `
  CREATE INDEX IF NOT EXISTS idx_event_media_room_kind ON event_media(room_id, media_kind, event_id);
`;

export const CREATE_INDEX_REACTIONS_TARGET = `
  CREATE INDEX IF NOT EXISTS idx_event_reactions_target_key ON event_reactions(target_event_id, reaction_canonical_key);
`;

export const CREATE_INDEX_REACTIONS_TARGET_SENDER = `
  CREATE INDEX IF NOT EXISTS idx_event_reactions_target_sender_key
  ON event_reactions(target_event_id, sender, reaction_canonical_key);
`;

export const CREATE_INDEX_REACTION_SUMMARY_ROOM = `
  CREATE INDEX IF NOT EXISTS idx_event_reaction_summary_room
  ON event_reaction_summary(room_id, reaction_canonical_key, latest_ts DESC);
`;

export const CREATE_INDEX_CUSTOM_EMOJI_ALIASES = `
  CREATE INDEX IF NOT EXISTS idx_custom_emoji_aliases_shortcode
  ON custom_emoji_aliases(shortcode_lc, usage_count DESC, last_seen_ts DESC);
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
    indexed_event_count INTEGER NOT NULL DEFAULT 0,
    indexed_message_count INTEGER NOT NULL DEFAULT 0,
    indexed_reaction_count INTEGER NOT NULL DEFAULT 0,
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
  CREATE_EVENTS_TABLE,
  CREATE_EVENT_MENTIONS_TABLE,
  CREATE_EVENT_URLS_TABLE,
  CREATE_EVENT_MEDIA_TABLE,
  CREATE_EVENT_POLLS_TABLE,
  CREATE_EVENT_REACTIONS_TABLE,
  CREATE_EVENT_REACTION_SUMMARY_TABLE,
  CREATE_CUSTOM_EMOJI_ALIASES_TABLE,
  CREATE_FTS_TABLE,
  CREATE_FTS_TRIGGER_INSERT,
  CREATE_FTS_TRIGGER_DELETE,
  CREATE_FTS_TRIGGER_UPDATE,
  CREATE_INDEX_EVENTS_ROOM_TS,
  // A single-column secondary index also covers rowid: cheap room membership for counts.
  'CREATE INDEX IF NOT EXISTS idx_events_room_rowid ON events(room_id);',
  'CREATE INDEX IF NOT EXISTS idx_events_sender_ts_id ON events(room_id, sender, origin_server_ts DESC, event_id DESC);',
  // Stable chronological paging, including large groups with equal timestamps.
  'CREATE INDEX IF NOT EXISTS idx_events_room_ts_id ON events(room_id, origin_server_ts DESC, event_id DESC);',
  CREATE_INDEX_EVENTS_SENDER,
  CREATE_INDEX_EVENTS_MENTIONS,
  CREATE_INDEX_EVENTS_MENTIONS_TS_ID,
  CREATE_INDEX_EVENTS_THREAD,
  CREATE_INDEX_EVENTS_REPLY,
  CREATE_INDEX_EVENTS_HAS_URL,
  CREATE_INDEX_EVENT_MENTIONS,
  CREATE_INDEX_EVENT_URLS,
  CREATE_INDEX_EVENT_MEDIA,
  CREATE_INDEX_REACTIONS_TARGET,
  CREATE_INDEX_REACTIONS_TARGET_SENDER,
  CREATE_INDEX_REACTION_SUMMARY_ROOM,
  CREATE_INDEX_CUSTOM_EMOJI_ALIASES,
  CREATE_META_TABLE,
  CREATE_BACKFILL_JOBS_TABLE,
  CREATE_INDEX_BACKFILL_ROOM_STATUS,
  CREATE_INDEX_BACKFILL_UNIQUE_MAIN,
  CREATE_INDEX_BACKFILL_GAP_ACTIVE,
];
