/* eslint-disable no-restricted-globals, no-restricted-syntax */

import sqlite3WasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url';
import { mentionCandidateFilter } from './nameMentionsQuery';
import { rebuildNormalizedSearchIndex } from './normalizeSearchIndex';
import { normalizeIndexQuery } from './searchText';
import { buildIndexableEvent, reindexStoredEventContent } from './eventIndexUtils';
import { ALL_SCHEMA_SQL, SCHEMA_VERSION } from './schema';
import type {
  BackfillJob,
  BackfillJobStatus,
  CustomEmojiAlias,
  IndexableEvent,
  ReactionSearchFilter,
  RoomIndexStatus,
  StoredMessage,
  StoredReactionSummary,
  WorkerRequest,
  WorkerResponse,
} from './types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any = null;
let persistentStorageAvailable = false;
let currentUserId: string | null = null;
let sqlite3ModulePromise: Promise<any> | null = null;

function isIgnorableOpfsBootstrapMessage(args: unknown[]): boolean {
  return args.some((arg) =>
    typeof arg === 'string' && arg.includes('Ignoring inability to install OPFS sqlite3_vfs')
  );
}

async function loadSqlite3(): Promise<any> {
  if (!sqlite3ModulePromise) {
    const workerGlobal = self as typeof globalThis & {
      sqlite3ApiConfig?: {
        warn?: (...args: unknown[]) => void;
        error?: (...args: unknown[]) => void;
      };
    };

    // sqlite-wasm always probes the shared-memory OPFS VFS first. In our app we
    // intentionally use opfs-sahpool, which does not require COOP/COEP, so that
    // bootstrap warning is noise unless sahpool init later fails.
    workerGlobal.sqlite3ApiConfig = {
      warn: (...args: unknown[]) => {
        if (isIgnorableOpfsBootstrapMessage(args)) return;
        console.warn(...args);
      },
      error: (...args: unknown[]) => {
        if (isIgnorableOpfsBootstrapMessage(args)) return;
        console.error(...args);
      },
    };

    sqlite3ModulePromise = import('@sqlite.org/sqlite-wasm')
      .then(({ default: sqlite3InitModule }) =>
        (sqlite3InitModule as any)({
          // Use Vite-managed asset URLs so dev and prod resolve the wasm identically.
          locateFile: (path: string) => (path === 'sqlite3.wasm' ? sqlite3WasmUrl : path),
        })
      )
      .finally(() => {
        delete workerGlobal.sqlite3ApiConfig;
      });
  }

  return sqlite3ModulePromise;
}

function now(): number {
  return Date.now();
}

function send(response: WorkerResponse) {
  self.postMessage(response);
}

function sendError(id: number, message: string) {
  send({ id, type: 'error', message });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function query(sql: string, bind?: any[]): any[][] {
  if (!db) throw new Error('DB not initialized');
  return db.exec({ sql, bind, returnValue: 'resultRows', rowMode: 'array' });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function run(sql: string, bind?: any[]): void {
  if (!db) throw new Error('DB not initialized');
  db.exec({ sql, bind });
}

function beginTransaction(): void {
  run('BEGIN TRANSACTION;');
}

function commitTransaction(): void {
  run('COMMIT;');
}

function rollbackTransaction(): void {
  try {
    run('ROLLBACK;');
  } catch {
    // ignore rollback errors
  }
}

function tableExists(tableName: string): boolean {
  const rows = query(
    `SELECT name
     FROM sqlite_master
     WHERE type IN ('table', 'view') AND name = ?
     LIMIT 1;`,
    [tableName]
  );
  return rows.length > 0;
}

function tableColumnExists(tableName: string, columnName: string): boolean {
  const rows = query(`PRAGMA table_info(${tableName});`);
  return rows.some((row) => row[1] === columnName);
}

function getSchemaVersion(): number {
  if (!tableExists('meta')) return 0;
  const rows = query("SELECT value FROM meta WHERE key = 'schema_version' LIMIT 1;");
  return Number.parseInt(String(rows[0]?.[0] ?? '0'), 10) || 0;
}

function getPreservedRoomSettings(): Array<{ roomId: string; backfetchEnabled: boolean }> {
  if (!tableExists('rooms')) return [];
  return query('SELECT room_id, COALESCE(backfetch_enabled, 0) FROM rooms;').map((row) => ({
    roomId: row[0] as string,
    backfetchEnabled: (row[1] as number) === 1,
  }));
}

function resetSchema(preservedRooms: Array<{ roomId: string; backfetchEnabled: boolean }>): void {
  const dropStatements = [
    'DROP TRIGGER IF EXISTS events_ai;',
    'DROP TRIGGER IF EXISTS events_ad;',
    'DROP TRIGGER IF EXISTS events_au;',
    'DROP TRIGGER IF EXISTS messages_ai;',
    'DROP TRIGGER IF EXISTS messages_ad;',
    'DROP TRIGGER IF EXISTS messages_au;',
    'DROP TABLE IF EXISTS events_fts;',
    'DROP TABLE IF EXISTS messages_fts;',
    'DROP TABLE IF EXISTS event_mentions;',
    'DROP TABLE IF EXISTS event_urls;',
    'DROP TABLE IF EXISTS event_media;',
    'DROP TABLE IF EXISTS event_polls;',
    'DROP TABLE IF EXISTS event_reaction_summary;',
    'DROP TABLE IF EXISTS event_reactions;',
    'DROP TABLE IF EXISTS custom_emoji_aliases;',
    'DROP TABLE IF EXISTS events;',
    'DROP TABLE IF EXISTS messages;',
    'DROP TABLE IF EXISTS backfill_jobs;',
    'DROP TABLE IF EXISTS rooms;',
    'DROP TABLE IF EXISTS meta;',
  ];

  beginTransaction();
  try {
    dropStatements.forEach((statement) => run(statement));
    ALL_SCHEMA_SQL.forEach((statement) => run(statement));
    run("INSERT INTO meta (key, value) VALUES ('schema_version', ?);", [String(SCHEMA_VERSION)]);

    const ts = now();
    preservedRooms.forEach(({ roomId, backfetchEnabled }) => {
      run(
        `INSERT INTO rooms (
          room_id, backfetch_enabled, backward_token, is_backward_complete, sync_head_event_id,
          newest_indexed_ts, oldest_indexed_ts, event_count, created_at, updated_at
        ) VALUES (?, ?, NULL, 0, NULL, NULL, NULL, 0, ?, ?);`,
        [roomId, backfetchEnabled ? 1 : 0, ts, ts]
      );
    });

    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function initializeSchema(): void {
  ALL_SCHEMA_SQL.forEach((statement) => run(statement));
  if (tableExists('backfill_jobs')) {
    if (!tableColumnExists('backfill_jobs', 'indexed_event_count')) {
      run('ALTER TABLE backfill_jobs ADD COLUMN indexed_event_count INTEGER NOT NULL DEFAULT 0;');
    }
    if (!tableColumnExists('backfill_jobs', 'indexed_message_count')) {
      run('ALTER TABLE backfill_jobs ADD COLUMN indexed_message_count INTEGER NOT NULL DEFAULT 0;');
    }
    if (!tableColumnExists('backfill_jobs', 'indexed_reaction_count')) {
      run('ALTER TABLE backfill_jobs ADD COLUMN indexed_reaction_count INTEGER NOT NULL DEFAULT 0;');
    }
  }
  const version = getSchemaVersion();
  if (version === 0) {
    run("INSERT INTO meta (key, value) VALUES ('schema_version', ?);", [String(SCHEMA_VERSION)]);
  }
}

function rebuildEventsFts(): void {
  run(`INSERT INTO events_fts(events_fts) VALUES ('rebuild');`);
}

function parseJsonRecord(json: unknown): Record<string, unknown> {
  try {
    const value = JSON.parse(String(json ?? '{}')) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // ignore malformed content
  }
  return {};
}

function migrateSchema(existingVersion: number): void {
  if (existingVersion >= SCHEMA_VERSION) return;
  if (!currentUserId) throw new Error('Missing current user id');

  if (existingVersion === 4) {
    const rows = query(
      `SELECT event_id, room_id, sender, origin_server_ts, type, effective_content_json
       FROM events;`
    );
    const ts = now();

    beginTransaction();
    try {
      rows.forEach((row) => {
        const reindexed = buildIndexableEvent({
          eventId: row[0] as string,
          roomId: row[1] as string,
          sender: row[2] as string,
          originServerTs: row[3] as number,
          type: row[4] as string,
          content: parseJsonRecord(row[5]),
          myUserId: currentUserId ?? '',
        });

        if (!reindexed) return;

        run(
          `UPDATE events
           SET search_text = ?, body = ?, formatted_body = ?, updated_at = ?
           WHERE event_id = ?;`,
          [
            reindexed.searchText ?? null,
            reindexed.body ?? null,
            reindexed.formattedBody ?? null,
            ts,
            reindexed.eventId,
          ]
        );
      });

      rebuildNormalizedSearchIndex(query, run);
      run("UPDATE meta SET value = ? WHERE key = 'schema_version';", [String(SCHEMA_VERSION)]);
      commitTransaction();
    } catch (error) {
      rollbackTransaction();
      throw error;
    }
    return;
  }

  if (existingVersion >= 5 && existingVersion <= 7) {
    beginTransaction();
    try {
      rebuildNormalizedSearchIndex(query, run);
      run("UPDATE meta SET value = ? WHERE key = 'schema_version';", [String(SCHEMA_VERSION)]);
      commitTransaction();
    } catch (error) {
      rollbackTransaction();
      throw error;
    }
    return;
  }

  run("UPDATE meta SET value = ? WHERE key = 'schema_version';", [String(SCHEMA_VERSION)]);
}

async function initDatabase(userId: string): Promise<void> {
  currentUserId = userId;

  const sqlite3 = await loadSqlite3();

  let DbClass;
  try {
    const poolUtil = await sqlite3.installOpfsSAHPoolVfs({
      name: 'cinny-msg-index',
      initialCapacity: 6,
    });
    DbClass = poolUtil.OpfsSAHPoolDb;
    persistentStorageAvailable = true;
  } catch {
    DbClass = sqlite3.oo1.DB;
    persistentStorageAvailable = false;
  }

  const safeName = userId.replace(/[^a-zA-Z0-9@._-]/g, '_');
  db = new DbClass(`/${safeName}.db`);

  const preservedRooms = getPreservedRoomSettings();
  const existingVersion = getSchemaVersion();
  const hasOldSchema = tableExists('messages') || (tableExists('rooms') && !tableExists('events'));
  const requiresReset = hasOldSchema || (existingVersion > 0 && existingVersion < 4);

  if (requiresReset) {
    resetSchema(preservedRooms);
  } else {
    initializeSchema();
    migrateSchema(existingVersion);
  }

  run("UPDATE backfill_jobs SET status = 'pending', updated_at = ? WHERE status = 'running';", [now()]);
  run(
    `UPDATE backfill_jobs
     SET status = 'failed', last_error = 'Gap job missing required bounds or start token', updated_at = ?
     WHERE kind = 'gap'
       AND (resume_token IS NULL OR from_event_id IS NULL OR to_event_id IS NULL)
       AND status IN ('pending', 'running', 'paused', 'blocked_retry', 'blocked_keys');`,
    [now()]
  );
}

function ensureRoom(roomId: string): void {
  const ts = now();
  run(
    `INSERT OR IGNORE INTO rooms (
      room_id, backfetch_enabled, backward_token, is_backward_complete, sync_head_event_id,
      newest_indexed_ts, oldest_indexed_ts, event_count, created_at, updated_at
    ) VALUES (?, 0, NULL, 0, NULL, NULL, NULL, 0, ?, ?);`,
    [roomId, ts, ts]
  );
}

function refreshRoomStats(roomId: string): void {
  run(
    `UPDATE rooms
     SET event_count = (SELECT COUNT(*) FROM events WHERE room_id = ?),
         newest_indexed_ts = (SELECT MAX(origin_server_ts) FROM events WHERE room_id = ?),
         oldest_indexed_ts = (SELECT MIN(origin_server_ts) FROM events WHERE room_id = ?),
         updated_at = ?
     WHERE room_id = ?;`,
    [roomId, roomId, roomId, now(), roomId]
  );
}

function deleteEventSideRows(eventId: string): void {
  run('DELETE FROM event_mentions WHERE event_id = ?;', [eventId]);
  run('DELETE FROM event_urls WHERE event_id = ?;', [eventId]);
  run('DELETE FROM event_media WHERE event_id = ?;', [eventId]);
  run('DELETE FROM event_polls WHERE event_id = ?;', [eventId]);
}

function cleanupCustomEmojiAliases(): void {
  run(
    `DELETE FROM custom_emoji_aliases
     WHERE reaction_mxc_url NOT IN (
       SELECT DISTINCT reaction_mxc_url
       FROM event_reactions
       WHERE reaction_mxc_url IS NOT NULL
     );`
  );
}

function getReactionSummary(
  targetEventId: string,
  reactionCanonicalKey: string
): { count: number; latestTs: number } | null {
  const rows = query(
    `SELECT count, latest_ts
     FROM event_reaction_summary
     WHERE target_event_id = ? AND reaction_canonical_key = ?
     LIMIT 1;`,
    [targetEventId, reactionCanonicalKey]
  );
  if (rows.length === 0) return null;
  return {
    count: rows[0][0] as number,
    latestTs: rows[0][1] as number,
  };
}

function upsertReactionSummary(event: IndexableEvent): void {
  if (!event.reaction) return;
  const summary = getReactionSummary(event.reaction.targetEventId, event.reaction.reactionCanonicalKey);
  if (!summary) {
    run(
      `INSERT INTO event_reaction_summary (
        target_event_id, room_id, reaction_kind, reaction_canonical_key,
        reaction_unicode, reaction_mxc_url, count, latest_ts
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?);`,
      [
        event.reaction.targetEventId,
        event.roomId,
        event.reaction.reactionKind,
        event.reaction.reactionCanonicalKey,
        event.reaction.reactionUnicode ?? null,
        event.reaction.reactionMxcUrl ?? null,
        event.originServerTs,
      ]
    );
    return;
  }

  run(
    `UPDATE event_reaction_summary
     SET count = count + 1, latest_ts = MAX(latest_ts, ?)
     WHERE target_event_id = ? AND reaction_canonical_key = ?;`,
    [event.originServerTs, event.reaction.targetEventId, event.reaction.reactionCanonicalKey]
  );
}

function decrementReactionSummary(
  roomId: string,
  targetEventId: string,
  reactionCanonicalKey: string
): void {
  const summary = getReactionSummary(targetEventId, reactionCanonicalKey);
  if (!summary) return;
  if (summary.count <= 1) {
    run(
      'DELETE FROM event_reaction_summary WHERE target_event_id = ? AND reaction_canonical_key = ?;',
      [targetEventId, reactionCanonicalKey]
    );
    return;
  }

  const latestTsRows = query(
    `SELECT MAX(origin_server_ts)
     FROM event_reactions
     WHERE room_id = ? AND target_event_id = ? AND reaction_canonical_key = ?;`,
    [roomId, targetEventId, reactionCanonicalKey]
  );
  const latestTs = (latestTsRows[0]?.[0] as number | null | undefined) ?? summary.latestTs;

  run(
    `UPDATE event_reaction_summary
     SET count = count - 1, latest_ts = ?
     WHERE target_event_id = ? AND reaction_canonical_key = ?;`,
    [latestTs, targetEventId, reactionCanonicalKey]
  );
}

function upsertCustomEmojiAlias(event: IndexableEvent): void {
  const { reaction } = event;
  if (!reaction?.reactionMxcUrl || !reaction.shortcode) return;

  const shortcodeLc = reaction.shortcode.toLowerCase();
  run(
    `INSERT INTO custom_emoji_aliases (
      reaction_mxc_url, shortcode, shortcode_lc, usage_count, last_seen_ts
    ) VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(reaction_mxc_url, shortcode_lc) DO UPDATE SET
      shortcode = excluded.shortcode,
      usage_count = usage_count + 1,
      last_seen_ts = MAX(last_seen_ts, excluded.last_seen_ts);`,
    [reaction.reactionMxcUrl, reaction.shortcode, shortcodeLc, event.originServerTs]
  );
}

function indexMainEvent(event: IndexableEvent): void {
  ensureRoom(event.roomId);
  deleteEventSideRows(event.eventId);

  // External-content FTS5 tables can desync if the content table uses REPLACE.
  run(
    `INSERT INTO events (
      event_id, room_id, sender, origin_server_ts, type, msgtype, content_kind,
      search_text, body, formatted_body, effective_content_json,
      mentions_room, mentions_user, thread_root_id, reply_to_event_id, relation_type,
      has_url, has_media, has_attachment, has_poll, has_sticker, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(event_id) DO UPDATE SET
      room_id = excluded.room_id,
      sender = excluded.sender,
      origin_server_ts = excluded.origin_server_ts,
      type = excluded.type,
      msgtype = excluded.msgtype,
      content_kind = excluded.content_kind,
      search_text = excluded.search_text,
      body = excluded.body,
      formatted_body = excluded.formatted_body,
      effective_content_json = excluded.effective_content_json,
      mentions_room = excluded.mentions_room,
      mentions_user = excluded.mentions_user,
      thread_root_id = excluded.thread_root_id,
      reply_to_event_id = excluded.reply_to_event_id,
      relation_type = excluded.relation_type,
      has_url = excluded.has_url,
      has_media = excluded.has_media,
      has_attachment = excluded.has_attachment,
      has_poll = excluded.has_poll,
      has_sticker = excluded.has_sticker,
      updated_at = excluded.updated_at;`,
    [
      event.eventId,
      event.roomId,
      event.sender,
      event.originServerTs,
      event.type,
      event.msgtype ?? null,
      event.contentKind,
      event.searchText ?? null,
      event.body ?? null,
      event.formattedBody ?? null,
      JSON.stringify(event.effectiveContent),
      event.mentionsRoom ? 1 : 0,
      event.mentionsUser ? 1 : 0,
      event.threadRootId ?? null,
      event.replyToEventId ?? null,
      event.relationType ?? null,
      event.hasUrl ? 1 : 0,
      event.hasMedia ? 1 : 0,
      event.hasAttachment ? 1 : 0,
      event.hasPoll ? 1 : 0,
      event.hasSticker ? 1 : 0,
      now(),
      now(),
    ]
  );

  event.mentions.forEach((mention) => {
    run(
      `INSERT OR IGNORE INTO event_mentions (event_id, room_id, mentioned_user_id)
       VALUES (?, ?, ?);`,
      [event.eventId, event.roomId, mention.userId]
    );
  });

  event.urls.forEach((url) => {
    run(
      `INSERT OR REPLACE INTO event_urls (event_id, url, url_domain)
       VALUES (?, ?, ?);`,
      [event.eventId, url.url, url.domain ?? null]
    );
  });

  if (event.media) {
    run(
      `INSERT OR REPLACE INTO event_media (
        event_id, room_id, media_kind, body, filename, mime_type, size, width, height, duration,
        mxc_url, encrypted_file_json, thumbnail_mxc_url, thumbnail_file_json, thumbnail_info_json,
        blurhash, spoiler, spoiler_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [
        event.eventId,
        event.roomId,
        event.media.mediaKind,
        event.media.body ?? null,
        event.media.filename ?? null,
        event.media.mimeType ?? null,
        event.media.size ?? null,
        event.media.width ?? null,
        event.media.height ?? null,
        event.media.duration ?? null,
        event.media.mxcUrl ?? null,
        event.media.encryptedFile ? JSON.stringify(event.media.encryptedFile) : null,
        event.media.thumbnailMxcUrl ?? null,
        event.media.thumbnailFile ? JSON.stringify(event.media.thumbnailFile) : null,
        event.media.thumbnailInfo ? JSON.stringify(event.media.thumbnailInfo) : null,
        event.media.blurhash ?? null,
        event.media.spoiler ? 1 : 0,
        event.media.spoilerReason ?? null,
      ]
    );
  }

  if (event.poll) {
    run(
      `INSERT OR REPLACE INTO event_polls (
        event_id, room_id, question, answers_json, max_selections, poll_kind, is_undisclosed
      ) VALUES (?, ?, ?, ?, ?, ?, ?);`,
      [
        event.eventId,
        event.roomId,
        event.poll.question,
        JSON.stringify(event.poll.answers),
        event.poll.maxSelections ?? null,
        event.poll.pollKind ?? null,
        event.poll.isUndisclosed ? 1 : 0,
      ]
    );
  }
}

function deleteReactionEventById(reactionEventId: string): void {
  const rows = query(
    `SELECT room_id, target_event_id, reaction_canonical_key
     FROM event_reactions
     WHERE reaction_event_id = ?
     LIMIT 1;`,
    [reactionEventId]
  );
  if (rows.length === 0) return;

  const roomId = rows[0][0] as string;
  const targetEventId = rows[0][1] as string;
  const reactionCanonicalKey = rows[0][2] as string;

  run('DELETE FROM event_reactions WHERE reaction_event_id = ?;', [reactionEventId]);
  decrementReactionSummary(roomId, targetEventId, reactionCanonicalKey);
}

function indexReactionEvent(event: IndexableEvent): void {
  ensureRoom(event.roomId);
  deleteReactionEventById(event.eventId);

  if (!event.reaction) return;

  run(
    `INSERT INTO event_reactions (
      reaction_event_id, room_id, target_event_id, sender, origin_server_ts,
      reaction_kind, reaction_canonical_key, reaction_unicode, reaction_mxc_url
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    [
      event.eventId,
      event.roomId,
      event.reaction.targetEventId,
      event.sender,
      event.originServerTs,
      event.reaction.reactionKind,
      event.reaction.reactionCanonicalKey,
      event.reaction.reactionUnicode ?? null,
      event.reaction.reactionMxcUrl ?? null,
    ]
  );

  upsertReactionSummary(event);
  upsertCustomEmojiAlias(event);
}

function indexEvents(events: IndexableEvent[]): void {
  if (events.length === 0) return;

  beginTransaction();
  try {
    const touchedRooms = new Set<string>();
    for (const event of events) {
      touchedRooms.add(event.roomId);
      if (event.contentKind === 'reaction') {
        indexReactionEvent(event);
      } else {
        indexMainEvent(event);
      }
    }
    touchedRooms.forEach((roomId) => refreshRoomStats(roomId));
    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function deleteEvent(roomId: string, eventId: string): void {
  beginTransaction();
  try {
    deleteReactionEventById(eventId);
    deleteEventSideRows(eventId);
    run('DELETE FROM event_reaction_summary WHERE target_event_id = ? AND room_id = ?;', [eventId, roomId]);
    run('DELETE FROM event_reactions WHERE target_event_id = ? AND room_id = ?;', [eventId, roomId]);
    run('DELETE FROM events WHERE event_id = ? AND room_id = ?;', [eventId, roomId]);
    refreshRoomStats(roomId);
    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function replacePrimaryKey(
  tableName: string,
  keyColumn: string,
  oldId: string,
  newId: string
): boolean {
  const existingOld = query(
    `SELECT 1 FROM ${tableName} WHERE ${keyColumn} = ? LIMIT 1;`,
    [oldId]
  );
  if (existingOld.length === 0) return false;

  const existingNew = query(
    `SELECT 1 FROM ${tableName} WHERE ${keyColumn} = ? LIMIT 1;`,
    [newId]
  );
  if (existingNew.length > 0) {
    run(`DELETE FROM ${tableName} WHERE ${keyColumn} = ?;`, [oldId]);
    return true;
  }

  run(`UPDATE ${tableName} SET ${keyColumn} = ? WHERE ${keyColumn} = ?;`, [newId, oldId]);
  return true;
}

function replaceEventId(roomId: string, oldEventId: string, newEventId: string): void {
  if (oldEventId === newEventId) return;

  beginTransaction();
  try {
    const replacedMainEvent = replacePrimaryKey('events', 'event_id', oldEventId, newEventId);
    if (replacedMainEvent) {
      run('UPDATE event_mentions SET event_id = ? WHERE event_id = ?;', [newEventId, oldEventId]);
      run('UPDATE event_urls SET event_id = ? WHERE event_id = ?;', [newEventId, oldEventId]);
      run('UPDATE event_media SET event_id = ? WHERE event_id = ?;', [newEventId, oldEventId]);
      run('UPDATE event_polls SET event_id = ? WHERE event_id = ?;', [newEventId, oldEventId]);
    }

    replacePrimaryKey('event_reactions', 'reaction_event_id', oldEventId, newEventId);

    run('UPDATE events SET thread_root_id = ? WHERE thread_root_id = ?;', [newEventId, oldEventId]);
    run('UPDATE events SET reply_to_event_id = ? WHERE reply_to_event_id = ?;', [newEventId, oldEventId]);
    run('UPDATE event_reactions SET target_event_id = ? WHERE target_event_id = ?;', [newEventId, oldEventId]);
    run(
      'UPDATE event_reaction_summary SET target_event_id = ? WHERE target_event_id = ?;',
      [newEventId, oldEventId]
    );

    run('UPDATE rooms SET sync_head_event_id = ? WHERE room_id = ? AND sync_head_event_id = ?;', [
      newEventId,
      roomId,
      oldEventId,
    ]);
    run(
      'UPDATE backfill_jobs SET from_event_id = ? WHERE room_id = ? AND from_event_id = ?;',
      [newEventId, roomId, oldEventId]
    );
    run('UPDATE backfill_jobs SET to_event_id = ? WHERE room_id = ? AND to_event_id = ?;', [
      newEventId,
      roomId,
      oldEventId,
    ]);

    refreshRoomStats(roomId);
    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function getStoredEventForReindex(eventId: string): IndexableEvent | null {
  const rows = query(
    `SELECT event_id, room_id, sender, origin_server_ts, type, content_kind, msgtype,
            body, formatted_body, effective_content_json, mentions_room, mentions_user,
            thread_root_id, reply_to_event_id, relation_type, has_url, has_media, has_attachment,
            has_poll, has_sticker
     FROM events
     WHERE event_id = ?
     LIMIT 1;`,
    [eventId]
  );
  if (rows.length === 0) return null;

  const row = rows[0];
  return {
    eventId: row[0] as string,
    roomId: row[1] as string,
    sender: row[2] as string,
    originServerTs: row[3] as number,
    type: row[4] as string,
    contentKind: row[5] as Exclude<IndexableEvent['contentKind'], 'reaction'>,
    msgtype: (row[6] as string | null | undefined) ?? undefined,
    body: (row[7] as string | null | undefined) ?? undefined,
    formattedBody: (row[8] as string | null | undefined) ?? undefined,
    effectiveContent: JSON.parse(String(row[9] ?? '{}')) as Record<string, unknown>,
    mentionsRoom: (row[10] as number) === 1,
    mentionsUser: (row[11] as number) === 1,
    mentions: [],
    threadRootId: (row[12] as string | null | undefined) ?? undefined,
    replyToEventId: (row[13] as string | null | undefined) ?? undefined,
    relationType: (row[14] as string | null | undefined) ?? undefined,
    hasUrl: (row[15] as number) === 1,
    hasMedia: (row[16] as number) === 1,
    hasAttachment: (row[17] as number) === 1,
    hasPoll: (row[18] as number) === 1,
    hasSticker: (row[19] as number) === 1,
    urls: [],
  };
}

function updateEventContent(eventId: string, content: Record<string, unknown>): void {
  if (!currentUserId) throw new Error('Missing current user id');
  const storedEvent = getStoredEventForReindex(eventId);
  if (!storedEvent) return;

  const reindexed = reindexStoredEventContent(storedEvent, content, currentUserId);
  if (!reindexed) return;

  beginTransaction();
  try {
    indexMainEvent(reindexed);
    refreshRoomStats(reindexed.roomId);
    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function getStoredMessageSelect(prefix?: string): string {
  const column = (name: string) => (prefix ? `${prefix}.${name}` : name);
  return `${prefix ? `${prefix}.rowid` : 'rowid'}, ${column('event_id')}, ${column('room_id')}, ${column('sender')}, ${column('origin_server_ts')}, ${column('type')}, ${column('msgtype')},
          ${column('content_kind')}, ${column('search_text')}, ${column('body')}, ${column('formatted_body')}, ${column('effective_content_json')},
          ${column('mentions_room')}, ${column('mentions_user')}, ${column('thread_root_id')}, ${column('reply_to_event_id')},
          ${column('relation_type')}, ${column('has_url')}, ${column('has_media')}, ${column('has_attachment')},
          ${column('has_poll')}, ${column('has_sticker')}`;
}

function mapStoredMessageRow(row: unknown[]): StoredMessage {
  return {
    row_id: row[0] as number,
    event_id: row[1] as string,
    room_id: row[2] as string,
    sender: row[3] as string,
    origin_server_ts: row[4] as number,
    type: row[5] as string,
    msgtype: row[6] as string | null,
    content_kind: row[7] as StoredMessage['content_kind'],
    search_text: row[8] as string | null,
    body: row[9] as string | null,
    formatted_body: row[10] as string | null,
    effective_content_json: row[11] as string,
    mentions_room: row[12] as number,
    mentions_user: row[13] as number,
    thread_root_id: row[14] as string | null,
    reply_to_event_id: row[15] as string | null,
    relation_type: row[16] as string | null,
    has_url: row[17] as number,
    has_media: row[18] as number,
    has_attachment: row[19] as number,
    has_poll: row[20] as number,
    has_sticker: row[21] as number,
  };
}

function getForcedReactionKeys(reactions?: ReactionSearchFilter): Set<string> {
  return new Set(
    reactions?.predicates.flatMap((predicate) =>
      (predicate.reactions ?? []).map((reaction) => reaction.canonicalKey)
    ) ?? []
  );
}

function getPreferredShortcodesForMxcUrls(mxcUrls: string[]): Map<string, string> {
  if (mxcUrls.length === 0) return new Map();

  const placeholders = mxcUrls.map(() => '?').join(', ');
  const rows = query(
    `SELECT reaction_mxc_url, shortcode
     FROM custom_emoji_aliases
     WHERE reaction_mxc_url IN (${placeholders})
     ORDER BY reaction_mxc_url ASC, usage_count DESC, last_seen_ts DESC, shortcode_lc ASC;`,
    mxcUrls
  );

  const shortcodeMap = new Map<string, string>();
  rows.forEach((row) => {
    const reactionMxcUrl = row[0] as string;
    const shortcode = row[1] as string;
    if (!shortcodeMap.has(reactionMxcUrl)) {
      shortcodeMap.set(reactionMxcUrl, shortcode);
    }
  });

  return shortcodeMap;
}

function getReactionSummariesForMessages(
  eventIds: string[],
  reactions?: ReactionSearchFilter,
  topLimit = 3
): Map<string, StoredReactionSummary[]> {
  if (eventIds.length === 0) return new Map();

  const placeholders = eventIds.map(() => '?').join(', ');
  const rows = query(
    `SELECT target_event_id, reaction_canonical_key, reaction_kind, reaction_unicode, reaction_mxc_url, count, latest_ts
     FROM event_reaction_summary
     WHERE target_event_id IN (${placeholders})
     ORDER BY target_event_id ASC, count DESC, latest_ts DESC, reaction_canonical_key ASC;`,
    eventIds
  );

  const shortcodeMap = getPreferredShortcodesForMxcUrls(
    Array.from(
      new Set(
        rows.flatMap((row) => {
          const reactionMxcUrl = row[4];
          return typeof reactionMxcUrl === 'string' ? [reactionMxcUrl] : [];
        })
      )
    )
  );
  const forcedKeys = getForcedReactionKeys(reactions);
  const summariesByEventId = new Map<string, StoredReactionSummary[]>();

  rows.forEach((row) => {
    const targetEventId = row[0] as string;
    const summary: StoredReactionSummary = {
      reactionCanonicalKey: row[1] as string,
      reactionKind: row[2] as StoredReactionSummary['reactionKind'],
      reactionUnicode: (row[3] as string | null) ?? undefined,
      reactionMxcUrl: (row[4] as string | null) ?? undefined,
      count: row[5] as number,
      latestTs: row[6] as number,
      shortcode: typeof row[4] === 'string' ? shortcodeMap.get(row[4] as string) : undefined,
    };

    const current = summariesByEventId.get(targetEventId) ?? [];
    if (current.some((item) => item.reactionCanonicalKey === summary.reactionCanonicalKey)) {
      return;
    }

    if (current.length < topLimit || forcedKeys.has(summary.reactionCanonicalKey)) {
      current.push(summary);
      summariesByEventId.set(targetEventId, current);
    }
  });

  summariesByEventId.forEach((summaries, targetEventId) => {
    summaries.sort((a, b) => {
      const countDiff = b.count - a.count;
      if (countDiff !== 0) return countDiff;
      return b.latestTs - a.latestTs;
    });
    summariesByEventId.set(targetEventId, summaries);
  });

  return summariesByEventId;
}

function applyReactionFilters(
  filters: string[],
  bind: Array<string | number>,
  reactions?: ReactionSearchFilter
): void {
  if (!reactions || reactions.predicates.length === 0) return;

  const predicateClauses = reactions.predicates.flatMap((predicate) => {
    const canonicalKeys =
      predicate.reactions
        ?.map((reaction) => reaction.canonicalKey)
        .filter((key): key is string => typeof key === 'string' && key.length > 0) ?? [];
    const hasCanonicalKey = canonicalKeys.length > 0;
    const hasSender = typeof predicate.sender === 'string' && predicate.sender.length > 0;

    if (!hasCanonicalKey && !hasSender) return [];

    if (hasCanonicalKey && hasSender) {
      const placeholders = canonicalKeys.map(() => '?').join(', ');
      bind.push(...canonicalKeys, predicate.sender as string);
      return [
        `EXISTS (
          SELECT 1
          FROM event_reactions er
          WHERE er.target_event_id = e.event_id
            AND er.reaction_canonical_key IN (${placeholders})
            AND er.sender = ?
        )`,
      ];
    }

    if (hasCanonicalKey) {
      const placeholders = canonicalKeys.map(() => '?').join(', ');
      bind.push(...canonicalKeys);
      return [
        `EXISTS (
          SELECT 1
          FROM event_reaction_summary ers
          WHERE ers.target_event_id = e.event_id
            AND ers.reaction_canonical_key IN (${placeholders})
        )`,
      ];
    }

    bind.push(predicate.sender as string);
    return [
      `EXISTS (
        SELECT 1
        FROM event_reactions er
        WHERE er.target_event_id = e.event_id
          AND er.sender = ?
      )`,
    ];
  });

  if (predicateClauses.length > 0) {
    filters.push(`(${predicateClauses.join(' OR ')})`);
  }
}

function applyDomainFilters(
  filters: string[],
  bind: Array<string | number>,
  domains?: string[]
): void {
  if (!domains || domains.length === 0) return;

  const normalizedDomains = domains
    .map((domain) => domain.trim().toLowerCase())
    .filter((domain) => domain.length > 0);
  if (normalizedDomains.length === 0) return;

  const placeholders = normalizedDomains.map(() => '?').join(', ');
  filters.push(
    `EXISTS (
      SELECT 1
      FROM event_urls eu
      WHERE eu.event_id = e.event_id
        AND eu.url_domain IN (${placeholders})
    )`
  );
  bind.push(...normalizedDomains);
}

function applyTypeFilters(
  filters: string[],
  bind: Array<string | number>,
  hasTypes?: string[]
): void {
  if (!hasTypes || hasTypes.length === 0) return;

  const typeFilters: string[] = [];
  const msgtypes = Array.from(
    new Set(
      hasTypes.flatMap((hasType) => {
        if (hasType === 'image') return ['m.image'];
        if (hasType === 'video') return ['m.video'];
        if (hasType === 'audio') return ['m.audio'];
        if (hasType === 'file') return ['m.file'];
        if (hasType === 'location') return ['m.location'];
        return [];
      })
    )
  );

  if (msgtypes.length > 0) {
    const placeholders = msgtypes.map(() => '?').join(', ');
    typeFilters.push(`e.msgtype IN (${placeholders})`);
    bind.push(...msgtypes);
  }

  if (hasTypes.includes('sticker')) {
    typeFilters.push('e.has_sticker = 1');
  }
  if (hasTypes.includes('url')) {
    typeFilters.push('e.has_url = 1');
  }
  if (hasTypes.includes('poll')) {
    typeFilters.push('e.has_poll = 1');
  }

  if (typeFilters.length > 0) {
    filters.push(`(${typeFilters.join(' OR ')})`);
  }
}

function search(
  roomIds: string[],
  searchQuery: string,
  orderBy: string | undefined,
  limit: number,
  pageToken?: string,
  senders?: string[],
  mentionedUser?: boolean,
  mentionedRoom?: boolean,
  mentionedUserIds?: string[],
  domains?: string[],
  hasTypes?: string[],
  reactions?: ReactionSearchFilter,
  afterTs?: number,
  beforeTs?: number
): { results: StoredMessage[]; total: number } {
  if (roomIds.length === 0) {
    return { results: [], total: 0 };
  }

  const roomPlaceholders = roomIds.map(() => '?').join(', ');
  const useFullTextSearch = searchQuery.trim().length > 0;
  const filters = [`e.room_id IN (${roomPlaceholders})`];
  const baseBind: Array<string | number> = [...roomIds];

  if (useFullTextSearch) {
    filters.push('events_fts MATCH ?');
    baseBind.push(normalizeIndexQuery(searchQuery));
  }

  if (senders && senders.length > 0) {
    const senderPlaceholders = senders.map(() => '?').join(', ');
    filters.push(`e.sender IN (${senderPlaceholders})`);
    baseBind.push(...senders);
  }

  if (mentionedUser) {
    filters.push('e.mentions_user = 1');
  }

  if (mentionedRoom) {
    filters.push('e.mentions_room = 1');
  }

  if (mentionedUserIds && mentionedUserIds.length > 0) {
    const mentionPlaceholders = mentionedUserIds.map(() => '?').join(', ');
    filters.push(
      `EXISTS (
        SELECT 1
        FROM event_mentions em
        WHERE em.event_id = e.event_id
          AND em.mentioned_user_id IN (${mentionPlaceholders})
      )`
    );
    baseBind.push(...mentionedUserIds);
  }

  applyTypeFilters(filters, baseBind, hasTypes);
  applyDomainFilters(filters, baseBind, domains);
  applyReactionFilters(filters, baseBind, reactions);

  if (typeof afterTs === 'number' && Number.isFinite(afterTs)) {
    filters.push('e.origin_server_ts >= ?');
    baseBind.push(afterTs);
  }

  if (typeof beforeTs === 'number' && Number.isFinite(beforeTs)) {
    filters.push('e.origin_server_ts <= ?');
    baseBind.push(beforeTs);
  }

  let paginationClause = '';
  let paginationBind: Array<string | number> = [];
  let sortClause = 'e.origin_server_ts DESC, e.event_id DESC';
  let limitOffsetClause = 'LIMIT ?';
  let limitOffsetBind: Array<string | number> = [limit];

  if (orderBy === 'rank') {
    const offset = pageToken ? parseInt(pageToken, 10) : 0;
    if (useFullTextSearch) {
      sortClause = 'bm25(events_fts) ASC, e.origin_server_ts DESC, e.event_id DESC';
      limitOffsetClause = 'LIMIT ? OFFSET ?';
      limitOffsetBind = [limit, Number.isNaN(offset) ? 0 : offset];
    }
  } else if (orderBy === 'oldest') {
    sortClause = 'e.origin_server_ts ASC, e.event_id ASC';
    if (pageToken) {
      try {
        const parsed = JSON.parse(pageToken) as { ts?: number; eventId?: string };
        if (typeof parsed.ts === 'number' && typeof parsed.eventId === 'string') {
          paginationClause =
            ' AND (e.origin_server_ts > ? OR (e.origin_server_ts = ? AND e.event_id > ?))';
          paginationBind = [parsed.ts, parsed.ts, parsed.eventId];
        }
      } catch {
        // ignore invalid pagination token
      }
    }
  } else if (pageToken) {
    try {
      const parsed = JSON.parse(pageToken) as { ts?: number; eventId?: string };
      if (typeof parsed.ts === 'number' && typeof parsed.eventId === 'string') {
        paginationClause =
          ' AND (e.origin_server_ts < ? OR (e.origin_server_ts = ? AND e.event_id < ?))';
        paginationBind = [parsed.ts, parsed.ts, parsed.eventId];
      }
    } catch {
      // ignore invalid pagination token
    }
  }

  const filteredBind = [...baseBind, ...paginationBind];

  const countRows = query(
    `SELECT COUNT(*)
     FROM events e
     ${useFullTextSearch ? 'JOIN events_fts ON events_fts.rowid = e.rowid' : ''}
     WHERE ${filters.join(' AND ')};`,
    baseBind
  );
  const total = (countRows[0]?.[0] as number) ?? 0;

  const rows = query(
    `SELECT ${getStoredMessageSelect('e')}
     FROM events e
     ${useFullTextSearch ? 'JOIN events_fts ON events_fts.rowid = e.rowid' : ''}
     WHERE ${filters.join(' AND ')}${paginationClause}
     ORDER BY ${sortClause}
     ${limitOffsetClause};`,
    [...filteredBind, ...limitOffsetBind]
  );

  const results = rows.map((row) => mapStoredMessageRow(row));
  const reactionSummaries = getReactionSummariesForMessages(
    results.map((message) => message.event_id),
    reactions
  );

  return {
    results: results.map((message) => ({
      ...message,
      reaction_summaries: reactionSummaries.get(message.event_id),
    })),
    total,
  };
}

function searchCount(
  roomIds: string[],
  searchQuery: string,
  senders?: string[],
  mentionedUser?: boolean,
  mentionedRoom?: boolean,
  mentionedUserIds?: string[],
  domains?: string[],
  hasTypes?: string[],
  reactions?: ReactionSearchFilter,
  afterTs?: number,
  beforeTs?: number
): number {
  return search(
    roomIds,
    searchQuery,
    undefined,
    1,
    undefined,
    senders,
    mentionedUser,
    mentionedRoom,
    mentionedUserIds,
    domains,
    hasTypes,
    reactions,
    afterTs,
    beforeTs
  ).total;
}

function searchSenders(roomIds: string[], senderQuery: string | undefined, limit: number): string[] {
  if (roomIds.length === 0) return [];

  const roomPlaceholders = roomIds.map(() => '?').join(', ');
  const bind: Array<string | number> = [...roomIds];
  let whereClause = `room_id IN (${roomPlaceholders})`;

  const trimmedQuery = senderQuery?.trim();
  if (trimmedQuery) {
    whereClause += ' AND sender LIKE ?';
    bind.push(`%${trimmedQuery}%`);
  }

  bind.push(limit);
  const rows = query(
    `SELECT sender
     FROM events
     WHERE ${whereClause}
     GROUP BY sender
     ORDER BY MAX(origin_server_ts) DESC, sender ASC
     LIMIT ?;`,
    bind
  );

  return rows.map((row) => row[0] as string);
}

function searchMentionedUsers(
  roomIds: string[],
  mentionedUserQuery: string | undefined,
  limit: number
): string[] {
  if (roomIds.length === 0) return [];

  const roomPlaceholders = roomIds.map(() => '?').join(', ');
  const bind: Array<string | number> = [...roomIds];
  let whereClause = `em.room_id IN (${roomPlaceholders})`;

  const trimmedQuery = mentionedUserQuery?.trim();
  if (trimmedQuery) {
    whereClause += ' AND em.mentioned_user_id LIKE ?';
    bind.push(`%${trimmedQuery}%`);
  }

  bind.push(limit);
  const rows = query(
    `SELECT em.mentioned_user_id
     FROM event_mentions em
     JOIN events e ON e.event_id = em.event_id
     WHERE ${whereClause}
     GROUP BY em.mentioned_user_id
     ORDER BY MAX(e.origin_server_ts) DESC, em.mentioned_user_id ASC
     LIMIT ?;`,
    bind
  );

  return rows.map((row) => row[0] as string);
}

function searchReactionSenders(
  roomIds: string[],
  senderQuery: string | undefined,
  limit: number
): string[] {
  if (roomIds.length === 0) return [];

  const roomPlaceholders = roomIds.map(() => '?').join(', ');
  const bind: Array<string | number> = [...roomIds];
  let whereClause = `room_id IN (${roomPlaceholders})`;

  const trimmedQuery = senderQuery?.trim();
  if (trimmedQuery) {
    whereClause += ' AND sender LIKE ?';
    bind.push(`%${trimmedQuery}%`);
  }

  bind.push(limit);
  const rows = query(
    `SELECT sender
     FROM event_reactions
     WHERE ${whereClause}
     GROUP BY sender
     ORDER BY MAX(origin_server_ts) DESC, sender ASC
     LIMIT ?;`,
    bind
  );

  return rows.map((row) => row[0] as string);
}

function searchUrlDomains(roomIds: string[], domainQuery: string | undefined, limit: number): string[] {
  if (roomIds.length === 0) return [];

  const roomPlaceholders = roomIds.map(() => '?').join(', ');
  const bind: Array<string | number> = [...roomIds];
  let whereClause = `e.room_id IN (${roomPlaceholders}) AND eu.url_domain IS NOT NULL`;

  const trimmedQuery = domainQuery?.trim().toLowerCase();
  if (trimmedQuery) {
    whereClause += ' AND eu.url_domain LIKE ?';
    bind.push(`%${trimmedQuery}%`);
  }

  bind.push(limit);
  const rows = query(
    `SELECT eu.url_domain
     FROM event_urls eu
     JOIN events e ON e.event_id = eu.event_id
     WHERE ${whereClause}
     GROUP BY eu.url_domain
     ORDER BY COUNT(*) DESC, MAX(e.origin_server_ts) DESC, eu.url_domain ASC
     LIMIT ?;`,
    bind
  );

  return rows.map((row) => row[0] as string);
}

function listMentions(
  roomId: string,
  limit: number,
  offset: number,
  names: string[] = []
): { results: StoredMessage[]; total: number } {
  // The default path uses the partial mention-column index; names opt into FTS.
  const { where, bind } = mentionCandidateFilter(roomId, names);
  const total = (query(`SELECT COUNT(*) FROM events WHERE ${where};`, bind)[0]?.[0] as number) ?? 0;
  const rows = query(
    `SELECT ${getStoredMessageSelect()} FROM events WHERE ${where}
     ORDER BY origin_server_ts DESC, event_id DESC LIMIT ? OFFSET ?;`,
    [...bind, limit, offset]
  );
  return { results: rows.map((row) => mapStoredMessageRow(row)), total };
}

function lookupCustomEmoji(shortcodeQuery: string, limit: number): CustomEmojiAlias[] {
  const normalized = shortcodeQuery.trim().toLowerCase();
  if (!normalized) return [];

  const rows = query(
    `SELECT reaction_mxc_url, shortcode, usage_count, last_seen_ts
     FROM custom_emoji_aliases
     WHERE shortcode_lc LIKE ?
     ORDER BY usage_count DESC, last_seen_ts DESC, shortcode_lc ASC
     LIMIT ?;`,
    [`%${normalized}%`, limit]
  );

  return rows.map((row) => ({
    reactionMxcUrl: row[0] as string,
    shortcode: row[1] as string,
    usageCount: row[2] as number,
    lastSeenTs: row[3] as number,
  }));
}

function getStoredMessage(roomId: string, eventId: string): StoredMessage | null {
  const rows = query(
    `SELECT ${getStoredMessageSelect()}
     FROM events
     WHERE room_id = ? AND event_id = ?
     LIMIT 1;`,
    [roomId, eventId]
  );
  if (rows.length === 0) return null;
  return mapStoredMessageRow(rows[0]);
}

function getStoredMessageDebug(
  roomId: string,
  eventId: string
): { message: StoredMessage | null; fts_search_text: string | null } {
  const message = getStoredMessage(roomId, eventId);
  if (!message?.row_id) {
    return {
      message,
      fts_search_text: null,
    };
  }

  const ftsRows = query(
    `SELECT search_text
     FROM events_fts
     WHERE rowid = ?
     LIMIT 1;`,
    [message.row_id]
  );

  return {
    message,
    fts_search_text: (ftsRows[0]?.[0] as string | null | undefined) ?? null,
  };
}

function debugSearchMatch(roomId: string, eventId: string, queryText: string): { query: string; matches: boolean } {
  const rows = query(
    `SELECT 1
     FROM events e
     JOIN events_fts ON events_fts.rowid = e.rowid
     WHERE e.room_id = ?
       AND e.event_id = ?
       AND events_fts MATCH ?
     LIMIT 1;`,
    [roomId, eventId, normalizeIndexQuery(queryText)]
  );

  return {
    query: queryText,
    matches: rows.length > 0,
  };
}

function getMainJobStatus(roomId: string): BackfillJobStatus | null {
  const rows = query(
    `SELECT status
     FROM backfill_jobs
     WHERE room_id = ? AND kind = 'main'
     ORDER BY job_id DESC
     LIMIT 1;`,
    [roomId]
  );
  return rows.length === 0 ? null : (rows[0][0] as BackfillJobStatus);
}

function getRoomStatus(roomId: string): RoomIndexStatus | null {
  const rows = query(
    `SELECT room_id, backfetch_enabled, backward_token, is_backward_complete,
            sync_head_event_id, newest_indexed_ts, oldest_indexed_ts, event_count
     FROM rooms
     WHERE room_id = ?
     LIMIT 1;`,
    [roomId]
  );
  if (rows.length === 0) return null;

  const counts = query(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0),
       COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0),
       COALESCE(SUM(CASE WHEN status IN ('blocked_retry', 'blocked_keys') THEN 1 ELSE 0 END), 0)
     FROM backfill_jobs
     WHERE room_id = ? AND status NOT IN ('completed', 'failed');`,
    [roomId]
  );

  const row = rows[0];
  const countRow = counts[0] ?? [0, 0, 0];
  return {
    roomId: row[0] as string,
    backfetchEnabled: (row[1] as number) === 1,
    backwardToken: row[2] as string | null,
    isBackwardComplete: (row[3] as number) === 1,
    syncHeadEventId: row[4] as string | null,
    newestIndexedTs: row[5] as number | null,
    oldestIndexedTs: row[6] as number | null,
    eventCount: row[7] as number,
    pendingJobs: countRow[0] as number,
    runningJobs: countRow[1] as number,
    blockedJobs: countRow[2] as number,
    mainJobStatus: getMainJobStatus(roomId),
  };
}

function listIndexedRooms(limit: number, offset: number): { rooms: RoomIndexStatus[]; total: number } {
  const totalRows = query(
    `SELECT COUNT(*)
     FROM rooms
     WHERE event_count > 0;`
  );
  const total = (totalRows[0]?.[0] as number | undefined) ?? 0;

  const rows = query(
    `SELECT room_id
     FROM rooms
     WHERE event_count > 0
     ORDER BY event_count DESC, newest_indexed_ts DESC, room_id ASC
     LIMIT ? OFFSET ?;`,
    [limit, offset]
  );

  return {
    rooms: rows
      .map((row) => getRoomStatus(row[0] as string))
      .filter((status): status is RoomIndexStatus => status !== null),
    total,
  };
}

function hasEvent(roomId: string, eventId: string): boolean {
  const rows = query(
    `SELECT 1
     FROM events
     WHERE room_id = ? AND event_id = ?
     UNION
     SELECT 1
     FROM event_reactions
     WHERE room_id = ? AND reaction_event_id = ?
     LIMIT 1;`,
    [roomId, eventId, roomId, eventId]
  );
  return rows.length > 0;
}

function getEventTimestamp(roomId: string, eventId: string): number | null {
  const rows = query(
    'SELECT origin_server_ts FROM events WHERE room_id = ? AND event_id = ? LIMIT 1;',
    [roomId, eventId]
  );
  return rows.length === 0 ? null : ((rows[0]?.[0] as number | null | undefined) ?? null);
}

function hasActiveGapJob(roomId: string): boolean {
  const rows = query(
    `SELECT 1
     FROM backfill_jobs
     WHERE room_id = ?
       AND kind = 'gap'
       AND status IN ('pending', 'running', 'paused', 'blocked_keys', 'blocked_retry')
     LIMIT 1;`,
    [roomId]
  );
  return rows.length > 0;
}

function pruneCompletedGapJobs(roomId: string): void {
  run(
    `DELETE FROM backfill_jobs
     WHERE room_id = ?
       AND kind = 'gap'
       AND status = 'completed'
       AND job_id NOT IN (
         SELECT job_id
         FROM backfill_jobs
         WHERE room_id = ?
           AND kind = 'gap'
           AND status = 'completed'
         ORDER BY updated_at DESC, job_id DESC
         LIMIT 5
       );`,
    [roomId, roomId]
  );
}

function ensureMainJob(roomId: string): void {
  const existing = query(
    `SELECT 1
     FROM backfill_jobs
     WHERE room_id = ? AND kind = 'main'
     LIMIT 1;`,
    [roomId]
  );
  if (existing.length > 0) return;

  const syncHeadRows = query('SELECT sync_head_event_id FROM rooms WHERE room_id = ?;', [roomId]);
  const syncHead = (syncHeadRows[0]?.[0] as string | null | undefined) ?? null;
  const ts = now();
  run(
    `INSERT INTO backfill_jobs (
      room_id, kind, status, from_event_id, to_event_id, resume_token, retry_at,
      failure_count, processed_event_count, indexed_event_count, indexed_message_count,
      indexed_reaction_count, last_error, created_at, updated_at
    ) VALUES (?, 'main', 'pending', ?, NULL, NULL, NULL, 0, 0, 0, 0, 0, NULL, ?, ?);`,
    [roomId, syncHead, ts, ts]
  );
  run('UPDATE rooms SET is_backward_complete = 0, updated_at = ? WHERE room_id = ?;', [ts, roomId]);
}

function setBackfetchEnabled(roomId: string, enabled: boolean, latestEventId?: string): void {
  beginTransaction();
  try {
    ensureRoom(roomId);

    const currentRows = query(
      'SELECT backfetch_enabled, sync_head_event_id FROM rooms WHERE room_id = ?;',
      [roomId]
    );
    const wasEnabled = ((currentRows[0]?.[0] as number | undefined) ?? 0) === 1;
    const currentSyncHead = (currentRows[0]?.[1] as string | null | undefined) ?? null;

    if (!enabled) {
      run('UPDATE rooms SET backfetch_enabled = 0, updated_at = ? WHERE room_id = ?;', [now(), roomId]);
      run(
        `UPDATE backfill_jobs
         SET status = 'paused', retry_at = NULL, updated_at = ?
         WHERE room_id = ? AND status IN ('pending', 'running', 'blocked_retry', 'blocked_keys');`,
        [now(), roomId]
      );
      commitTransaction();
      return;
    }

    if (!currentSyncHead) {
      if (!latestEventId) {
        throw new Error('Cannot enable backfetch: latest room event is not available yet.');
      }
      run('UPDATE rooms SET sync_head_event_id = ?, updated_at = ? WHERE room_id = ?;', [
        latestEventId,
        now(),
        roomId,
      ]);
    }

    ensureMainJob(roomId);

    if (!wasEnabled) {
      run(
        `UPDATE backfill_jobs
         SET status = 'pending', retry_at = NULL, failure_count = 0, updated_at = ?
         WHERE room_id = ? AND status IN ('paused', 'blocked_keys');`,
        [now(), roomId]
      );
    } else {
      run(
        `UPDATE backfill_jobs
         SET status = 'pending', updated_at = ?
         WHERE room_id = ? AND status = 'paused';`,
        [now(), roomId]
      );
    }

    run('UPDATE rooms SET backfetch_enabled = 1, updated_at = ? WHERE room_id = ?;', [now(), roomId]);
    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function updateRoomProgress(
  roomId: string,
  backwardToken: string,
  oldestTs: number,
  fullyBackfilled: boolean
): void {
  run(
    `UPDATE rooms SET
       backward_token = ?,
       oldest_indexed_ts = MIN(COALESCE(oldest_indexed_ts, ?), ?),
       is_backward_complete = ?,
       updated_at = ?
     WHERE room_id = ?;`,
    [backwardToken, oldestTs, oldestTs, fullyBackfilled ? 1 : 0, now(), roomId]
  );
}

function setSyncHead(roomId: string, eventId: string): void {
  run('UPDATE rooms SET sync_head_event_id = ?, updated_at = ? WHERE room_id = ?;', [
    eventId,
    now(),
    roomId,
  ]);
}

function scheduleGapAndAdvanceSyncHead(
  roomId: string,
  oldestEventId: string,
  newestEventId: string,
  resumeToken: string | null
): void {
  beginTransaction();
  try {
    ensureRoom(roomId);
    const rows = query('SELECT backfetch_enabled, sync_head_event_id FROM rooms WHERE room_id = ?;', [
      roomId,
    ]);
    const backfetchEnabled = ((rows[0]?.[0] as number | undefined) ?? 0) === 1;
    const previousSyncHead = (rows[0]?.[1] as string | null | undefined) ?? null;
    const oldestEventTs = getEventTimestamp(roomId, oldestEventId);
    const previousSyncHeadTs = previousSyncHead ? getEventTimestamp(roomId, previousSyncHead) : null;
    const validOrdering =
      oldestEventTs !== null && previousSyncHeadTs !== null && previousSyncHeadTs < oldestEventTs;

    if (backfetchEnabled && previousSyncHead && previousSyncHead !== oldestEventId) {
      const hasActiveGap = hasActiveGapJob(roomId);

      if (!validOrdering) {
        commitTransaction();
        return;
      }

      if (!hasActiveGap) {
        if (!resumeToken) {
          commitTransaction();
          return;
        }

        const ts = now();
        run(
          `INSERT INTO backfill_jobs (
            room_id, kind, status, from_event_id, to_event_id, resume_token, retry_at,
            failure_count, processed_event_count, indexed_event_count, indexed_message_count,
            indexed_reaction_count, last_error, created_at, updated_at
          ) VALUES (?, 'gap', 'pending', ?, ?, ?, NULL, 0, 0, 0, 0, 0, NULL, ?, ?);`,
          [roomId, oldestEventId, previousSyncHead, resumeToken, ts, ts]
        );
        pruneCompletedGapJobs(roomId);
      }
    }

    if (backfetchEnabled) {
      run('UPDATE rooms SET sync_head_event_id = ?, updated_at = ? WHERE room_id = ?;', [
        newestEventId,
        now(),
        roomId,
      ]);
    }

    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function mapBackfillJobRow(row: unknown[]): BackfillJob {
  return {
    jobId: row[0] as number,
    roomId: row[1] as string,
    kind: row[2] as BackfillJob['kind'],
    status: row[3] as BackfillJobStatus,
    fromEventId: row[4] as string | null,
    toEventId: row[5] as string | null,
    resumeToken: row[6] as string | null,
    retryAt: row[7] as number | null,
    failureCount: (row[8] as number) ?? 0,
    processedEventCount: (row[9] as number) ?? 0,
    indexedEventCount: (row[10] as number) ?? 0,
    indexedMessageCount: (row[11] as number) ?? 0,
    indexedReactionCount: (row[12] as number) ?? 0,
    lastError: (row[13] as string | null) ?? null,
    createdAt: (row[14] as number) ?? 0,
    updatedAt: (row[15] as number) ?? 0,
  };
}

function listRoomBackfillJobs(roomId: string): BackfillJob[] {
  const rows = query(
    `SELECT job_id, room_id, kind, status, from_event_id, to_event_id, resume_token, retry_at,
            failure_count, processed_event_count, indexed_event_count, indexed_message_count,
            indexed_reaction_count, last_error, created_at, updated_at
     FROM backfill_jobs
     WHERE room_id = ?
     ORDER BY updated_at DESC, job_id DESC;`,
    [roomId]
  );
  return rows.map((row) => mapBackfillJobRow(row));
}

function claimNextBackfillJob(): BackfillJob | null {
  const ts = now();
  run('BEGIN IMMEDIATE TRANSACTION;');
  try {
    const rows = query(
      `SELECT j.job_id, j.room_id, j.kind, j.status, j.from_event_id, j.to_event_id,
              j.resume_token, j.retry_at, j.failure_count, j.processed_event_count,
              j.indexed_event_count, j.indexed_message_count, j.indexed_reaction_count,
              j.last_error, j.created_at, j.updated_at
       FROM backfill_jobs j
       JOIN rooms r ON r.room_id = j.room_id
       WHERE r.backfetch_enabled = 1
         AND (
           j.kind <> 'gap'
           OR (j.from_event_id IS NOT NULL AND j.to_event_id IS NOT NULL AND j.resume_token IS NOT NULL)
         )
         AND (
           j.status = 'pending'
           OR (j.status = 'blocked_retry' AND COALESCE(j.retry_at, 0) <= ?)
         )
       ORDER BY CASE WHEN j.kind = 'gap' THEN 0 ELSE 1 END, j.updated_at ASC
       LIMIT 1;`,
      [ts]
    );

    if (rows.length === 0) {
      commitTransaction();
      return null;
    }

    const job = mapBackfillJobRow(rows[0]);
    run(
      `UPDATE backfill_jobs
       SET status = 'running', retry_at = NULL, updated_at = ?
       WHERE job_id = ?;`,
      [ts, job.jobId]
    );
    commitTransaction();
    return { ...job, status: 'running', retryAt: null };
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function updateBackfillJobProgress(
  jobId: number,
  resumeToken: string | null,
  processedCountDelta = 0,
  indexedCountDelta = 0,
  indexedMessageCountDelta = 0,
  indexedReactionCountDelta = 0
): void {
  const processedDelta = Math.max(0, processedCountDelta);
  const indexedDelta = Math.max(0, indexedCountDelta);
  const indexedMessageDelta = Math.max(0, indexedMessageCountDelta);
  const indexedReactionDelta = Math.max(0, indexedReactionCountDelta);
  run(
    `UPDATE backfill_jobs
     SET resume_token = ?, status = 'running', retry_at = NULL,
         processed_event_count = processed_event_count + ?,
         indexed_event_count = indexed_event_count + ?,
         indexed_message_count = indexed_message_count + ?,
         indexed_reaction_count = indexed_reaction_count + ?,
         updated_at = ?
     WHERE job_id = ? AND status = 'running';`,
    [
      resumeToken,
      processedDelta,
      indexedDelta,
      indexedMessageDelta,
      indexedReactionDelta,
      now(),
      jobId,
    ]
  );
}

function completeBackfillJob(jobId: number): void {
  beginTransaction();
  try {
    const rows = query(
      'SELECT room_id, kind, status FROM backfill_jobs WHERE job_id = ? LIMIT 1;',
      [jobId]
    );
    if (rows.length === 0) {
      commitTransaction();
      return;
    }

    const roomId = rows[0][0] as string;
    const kind = rows[0][1] as string;
    const status = rows[0][2] as string;
    if (status !== 'running') {
      commitTransaction();
      return;
    }

    run(
      `UPDATE backfill_jobs
       SET status = 'completed', retry_at = NULL, updated_at = ?
       WHERE job_id = ?;`,
      [now(), jobId]
    );

    if (kind === 'main') {
      run('UPDATE rooms SET is_backward_complete = 1, updated_at = ? WHERE room_id = ?;', [
        now(),
        roomId,
      ]);
    }

    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function blockBackfillJobRetry(jobId: number, retryAt: number, error?: string): void {
  run(
    `UPDATE backfill_jobs
     SET status = 'blocked_retry', retry_at = ?, failure_count = failure_count + 1,
         last_error = ?, updated_at = ?
     WHERE job_id = ? AND status = 'running';`,
    [retryAt, error ?? null, now(), jobId]
  );
}

function blockBackfillJobKeys(jobId: number, error?: string): void {
  run(
    `UPDATE backfill_jobs
     SET status = 'blocked_keys', retry_at = NULL, last_error = ?, updated_at = ?
     WHERE job_id = ? AND status = 'running';`,
    [error ?? null, now(), jobId]
  );
}

function deleteRoomIndex(roomId: string): void {
  beginTransaction();
  try {
    run('DELETE FROM event_mentions WHERE room_id = ?;', [roomId]);
    run(
      'DELETE FROM event_urls WHERE event_id IN (SELECT event_id FROM events WHERE room_id = ?);',
      [roomId]
    );
    run('DELETE FROM event_media WHERE room_id = ?;', [roomId]);
    run('DELETE FROM event_polls WHERE room_id = ?;', [roomId]);
    run('DELETE FROM event_reaction_summary WHERE room_id = ?;', [roomId]);
    run('DELETE FROM event_reactions WHERE room_id = ?;', [roomId]);
    run('DELETE FROM events WHERE room_id = ?;', [roomId]);
    run('DELETE FROM backfill_jobs WHERE room_id = ?;', [roomId]);
    run('DELETE FROM rooms WHERE room_id = ?;', [roomId]);
    cleanupCustomEmojiAliases();
    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
}

function deleteDatabase(): void {
  if (!db) return;
  beginTransaction();
  try {
    run('DELETE FROM event_mentions;');
    run('DELETE FROM event_urls;');
    run('DELETE FROM event_media;');
    run('DELETE FROM event_polls;');
    run('DELETE FROM event_reaction_summary;');
    run('DELETE FROM event_reactions;');
    run('DELETE FROM custom_emoji_aliases;');
    run('DELETE FROM events;');
    run('DELETE FROM backfill_jobs;');
    run('DELETE FROM rooms;');
    run('DELETE FROM meta;');
    commitTransaction();
  } catch (error) {
    rollbackTransaction();
    throw error;
  }
  db.close();
  db = null;
}

function close(): void {
  if (db) {
    db.close();
    db = null;
  }
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case 'init':
        await initDatabase(msg.userId);
        send({ id: msg.id, type: 'ok', value: persistentStorageAvailable });
        break;
      case 'indexEvents':
        indexEvents(msg.events);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'deleteEvent':
        deleteEvent(msg.roomId, msg.eventId);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'replaceEventId':
        replaceEventId(msg.roomId, msg.oldEventId, msg.newEventId);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'updateEventContent':
        updateEventContent(msg.eventId, msg.content);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'search': {
        const result = search(
          msg.roomIds,
          msg.query,
          msg.orderBy,
          msg.limit,
          msg.pageToken,
          msg.senders,
          msg.mentionedUser,
          msg.mentionedRoom,
          msg.mentionedUserIds,
          msg.domains,
          msg.hasTypes,
          msg.reactions,
          msg.afterTs,
          msg.beforeTs
        );
        send({ id: msg.id, type: 'searchResults', results: result.results, total: result.total });
        break;
      }
      case 'searchCount': {
        const count = searchCount(
          msg.roomIds,
          msg.query,
          msg.senders,
          msg.mentionedUser,
          msg.mentionedRoom,
          msg.mentionedUserIds,
          msg.domains,
          msg.hasTypes,
          msg.reactions,
          msg.afterTs,
          msg.beforeTs
        );
        send({ id: msg.id, type: 'countResult', count });
        break;
      }
      case 'searchSenders':
        send({
          id: msg.id,
          type: 'senderResults',
          senders: searchSenders(msg.roomIds, msg.query, msg.limit),
        });
        break;
      case 'searchMentionedUsers':
        send({
          id: msg.id,
          type: 'mentionedUserResults',
          userIds: searchMentionedUsers(msg.roomIds, msg.query, msg.limit),
        });
        break;
      case 'searchReactionSenders':
        send({
          id: msg.id,
          type: 'reactionSenderResults',
          senders: searchReactionSenders(msg.roomIds, msg.query, msg.limit),
        });
        break;
      case 'searchUrlDomains':
        send({
          id: msg.id,
          type: 'urlDomainResults',
          domains: searchUrlDomains(msg.roomIds, msg.query, msg.limit),
        });
        break;
      case 'listMentions': {
        const mentionResult = listMentions(msg.roomId, msg.limit, msg.offset, msg.names);
        send({
          id: msg.id,
          type: 'mentionResults',
          results: mentionResult.results,
          total: mentionResult.total,
        });
        break;
      }
      case 'lookupCustomEmoji':
        send({
          id: msg.id,
          type: 'customEmojiResults',
          aliases: lookupCustomEmoji(msg.shortcodeQuery, msg.limit),
        });
        break;
      case 'getStoredMessage':
        send({ id: msg.id, type: 'storedMessage', message: getStoredMessage(msg.roomId, msg.eventId) });
        break;
      case 'getStoredMessageDebug':
        send({
          id: msg.id,
          type: 'storedMessageDebug',
          debug: getStoredMessageDebug(msg.roomId, msg.eventId),
        });
        break;
      case 'debugSearchMatch':
        send({
          id: msg.id,
          type: 'searchMatchDebug',
          debug: debugSearchMatch(msg.roomId, msg.eventId, msg.query),
        });
        break;
      case 'rebuildEventsFts':
        rebuildEventsFts();
        send({ id: msg.id, type: 'ok' });
        break;
      case 'getRoomStatus':
        send({ id: msg.id, type: 'roomStatus', status: getRoomStatus(msg.roomId) });
        break;
      case 'listIndexedRooms': {
        const indexedRooms = listIndexedRooms(msg.limit, msg.offset);
        send({ id: msg.id, type: 'indexedRooms', rooms: indexedRooms.rooms, total: indexedRooms.total });
        break;
      }
      case 'hasEvent':
        send({ id: msg.id, type: 'ok', value: hasEvent(msg.roomId, msg.eventId) });
        break;
      case 'setBackfetchEnabled':
        setBackfetchEnabled(msg.roomId, msg.enabled, msg.latestEventId);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'updateRoomProgress':
        updateRoomProgress(msg.roomId, msg.backwardToken, msg.oldestTs, msg.fullyBackfilled);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'setSyncHead':
        setSyncHead(msg.roomId, msg.eventId);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'scheduleGapAndAdvanceSyncHead':
        scheduleGapAndAdvanceSyncHead(
          msg.roomId,
          msg.oldestEventId,
          msg.newestEventId,
          msg.resumeToken
        );
        send({ id: msg.id, type: 'ok' });
        break;
      case 'listRoomBackfillJobs':
        send({ id: msg.id, type: 'backfillJobs', jobs: listRoomBackfillJobs(msg.roomId) });
        break;
      case 'claimNextBackfillJob':
        send({ id: msg.id, type: 'backfillJob', job: claimNextBackfillJob() });
        break;
      case 'updateBackfillJobProgress':
        updateBackfillJobProgress(
          msg.jobId,
          msg.resumeToken,
          msg.processedCountDelta ?? 0,
          msg.indexedCountDelta ?? 0,
          msg.indexedMessageCountDelta ?? 0,
          msg.indexedReactionCountDelta ?? 0
        );
        send({ id: msg.id, type: 'ok' });
        break;
      case 'completeBackfillJob':
        completeBackfillJob(msg.jobId);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'blockBackfillJobRetry':
        blockBackfillJobRetry(msg.jobId, msg.retryAt, msg.error);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'blockBackfillJobKeys':
        blockBackfillJobKeys(msg.jobId, msg.error);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'deleteRoomIndex':
        deleteRoomIndex(msg.roomId);
        send({ id: msg.id, type: 'ok' });
        break;
      case 'deleteDatabase':
        deleteDatabase();
        send({ id: msg.id, type: 'ok' });
        break;
      case 'close':
        close();
        send({ id: msg.id, type: 'ok' });
        break;
      default:
        sendError((msg as { id: number }).id, 'Unknown message type');
    }
  } catch (error) {
    sendError(msg.id, error instanceof Error ? error.message : String(error));
  }
};
