/* eslint-disable no-restricted-globals, no-restricted-syntax */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import sqlite3WasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url';

import { ALL_SCHEMA_SQL, SCHEMA_VERSION } from './schema';
import type {
  BackfillJob,
  BackfillJobStatus,
  IndexableEvent,
  RoomIndexStatus,
  StoredMessage,
  WorkerRequest,
  WorkerResponse,
} from './types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any = null;
let persistentStorageAvailable = false;

function now(): number {
  return Date.now();
}

function resolveWorkerAsset(file: string): string {
  if (file === 'sqlite3.wasm') return sqlite3WasmUrl;

  return new URL(file, self.location.href).href;
}

function send(response: WorkerResponse) {
  self.postMessage(response);
}

function sendError(id: number, message: string) {
  send({ id, type: 'error', message });
}

/** Execute SQL, returning rows as arrays. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function query(sql: string, bind?: any[]): any[][] {
  if (!db) throw new Error('DB not initialized');
  return db.exec({ sql, bind, returnValue: 'resultRows', rowMode: 'array' });
}

/** Execute SQL, no return value. */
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

function hasColumn(tableName: string, columnName: string): boolean {
  const rows = query(`PRAGMA table_info(${tableName});`);
  return rows.some((row) => row[1] === columnName);
}

function migrateDatabase(currentVersion: number): void {
  let version = currentVersion;

  if (version < 2) {
    if (!hasColumn('backfill_jobs', 'processed_event_count')) {
      run(
        'ALTER TABLE backfill_jobs ADD COLUMN processed_event_count INTEGER NOT NULL DEFAULT 0;'
      );
    }
    version = 2;
  }

  if (version !== currentVersion) {
    run("UPDATE meta SET value = ? WHERE key = 'schema_version';", [String(version)]);
  }
}

async function initDatabase(userId: string): Promise<void> {
  const sqlite3 = await sqlite3InitModule({
    locateFile: resolveWorkerAsset,
  });

  // Use OPFS SAH Pool VFS for persistent storage in worker
  let DbClass;
  try {
    const poolUtil = await sqlite3.installOpfsSAHPoolVfs({
      name: 'cinny-msg-index',
      initialCapacity: 6,
    });
    DbClass = poolUtil.OpfsSAHPoolDb;
    persistentStorageAvailable = true;
  } catch {
    // OPFS not available — fall back to in-memory
    DbClass = sqlite3.oo1.DB;
    persistentStorageAvailable = false;
  }

  const safeName = userId.replace(/[^a-zA-Z0-9@._-]/g, '_');
  db = new DbClass(`/${safeName}.db`);

  for (const sql of ALL_SCHEMA_SQL) {
    db.exec(sql);
  }

  // Set schema version + run migrations for existing DBs.
  const existing = query("SELECT value FROM meta WHERE key = 'schema_version';");
  if (existing.length === 0) {
    run("INSERT INTO meta (key, value) VALUES ('schema_version', ?);", [String(SCHEMA_VERSION)]);
  } else {
    const currentVersion = Number.parseInt(String(existing[0]?.[0] ?? '0'), 10);
    migrateDatabase(Number.isNaN(currentVersion) ? 0 : currentVersion);
  }

  if (!hasColumn('backfill_jobs', 'processed_event_count')) {
    run('ALTER TABLE backfill_jobs ADD COLUMN processed_event_count INTEGER NOT NULL DEFAULT 0;');
    run("UPDATE meta SET value = ? WHERE key = 'schema_version';", [String(SCHEMA_VERSION)]);
  }

  // Requeue abandoned running jobs after refresh/crash.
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
  run('INSERT OR IGNORE INTO rooms (room_id) VALUES (?);', [roomId]);
}

function indexEvents(events: IndexableEvent[]): void {
  if (events.length === 0) return;

  beginTransaction();
  try {
    for (const evt of events) {
      ensureRoom(evt.roomId);

      run(
        `INSERT OR REPLACE INTO messages
         (event_id, room_id, sender, origin_server_ts, type, msgtype, body, formatted_body,
          mentions_room, mentions_user, mention_user_ids, thread_root_id, reply_to_event_id, relation_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          evt.eventId,
          evt.roomId,
          evt.sender,
          evt.originServerTs,
          evt.type,
          evt.msgtype ?? null,
          evt.body ?? null,
          evt.formattedBody ?? null,
          evt.mentionsRoom ? 1 : 0,
          evt.mentionsUser ? 1 : 0,
          evt.mentionUserIds ? JSON.stringify(evt.mentionUserIds) : null,
          evt.threadRootId ?? null,
          evt.replyToEventId ?? null,
          evt.relationType ?? null,
        ]
      );

      // Update room stats
      run(
        `UPDATE rooms SET
           event_count = (SELECT COUNT(*) FROM messages WHERE room_id = ?),
           newest_indexed_ts = MAX(COALESCE(newest_indexed_ts, 0), ?),
           oldest_indexed_ts = MIN(COALESCE(oldest_indexed_ts, ?), ?)
         WHERE room_id = ?;`,
        [evt.roomId, evt.originServerTs, evt.originServerTs, evt.originServerTs, evt.roomId]
      );
    }
    commitTransaction();
  } catch (e) {
    rollbackTransaction();
    throw e;
  }
}

function deleteEvent(roomId: string, eventId: string): void {
  run('DELETE FROM messages WHERE event_id = ? AND room_id = ?;', [eventId, roomId]);
  run(
    'UPDATE rooms SET event_count = (SELECT COUNT(*) FROM messages WHERE room_id = ?) WHERE room_id = ?;',
    [roomId, roomId]
  );
}

function replaceEventId(roomId: string, oldEventId: string, newEventId: string): void {
  if (oldEventId === newEventId) return;

  beginTransaction();
  try {
    const existingOld = get<{ exists: number }>(
      'SELECT 1 as exists FROM messages WHERE room_id = ? AND event_id = ? LIMIT 1;',
      [roomId, oldEventId]
    );
    if (!existingOld) {
      commitTransaction();
      return;
    }

    const existingNew = get<{ exists: number }>(
      'SELECT 1 as exists FROM messages WHERE room_id = ? AND event_id = ? LIMIT 1;',
      [roomId, newEventId]
    );

    if (existingNew) {
      run('DELETE FROM messages WHERE room_id = ? AND event_id = ?;', [roomId, oldEventId]);
    } else {
      run('UPDATE messages SET event_id = ? WHERE room_id = ? AND event_id = ?;', [
        newEventId,
        roomId,
        oldEventId,
      ]);
    }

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

    commitTransaction();
  } catch (e) {
    rollbackTransaction();
    throw e;
  }
}

function updateEventBody(eventId: string, body: string, formattedBody?: string): void {
  if (formattedBody !== undefined) {
    run('UPDATE messages SET body = ?, formatted_body = ? WHERE event_id = ?;', [
      body,
      formattedBody,
      eventId,
    ]);
  } else {
    run('UPDATE messages SET body = ? WHERE event_id = ?;', [body, eventId]);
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
  hasTypes?: string[],
  afterTs?: number,
  beforeTs?: number
): { results: StoredMessage[]; total: number } {
  if (roomIds.length === 0) {
    return { results: [], total: 0 };
  }

  const roomPlaceholders = roomIds.map(() => '?').join(', ');
  const useFullTextSearch = searchQuery.trim().length > 0;
  const filters = [`m.room_id IN (${roomPlaceholders})`];
  const baseBind: Array<string | number> = [...roomIds];
  if (useFullTextSearch) {
    filters.push('messages_fts MATCH ?');
    baseBind.push(searchQuery);
  }

  if (senders && senders.length > 0) {
    const senderPlaceholders = senders.map(() => '?').join(', ');
    filters.push(`m.sender IN (${senderPlaceholders})`);
    baseBind.push(...senders);
  }

  if (mentionedUser) {
    filters.push('m.mentions_user = 1');
  }

  if (mentionedRoom) {
    filters.push('m.mentions_room = 1');
  }

  if (typeof afterTs === 'number' && Number.isFinite(afterTs)) {
    filters.push('m.origin_server_ts >= ?');
    baseBind.push(afterTs);
  }

  if (typeof beforeTs === 'number' && Number.isFinite(beforeTs)) {
    filters.push('m.origin_server_ts <= ?');
    baseBind.push(beforeTs);
  }

  if (hasTypes && hasTypes.length > 0) {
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
    const includeSticker = hasTypes.includes('sticker');
    const typeFilters: string[] = [];
    if (msgtypes.length > 0) {
      const msgtypePlaceholders = msgtypes.map(() => '?').join(', ');
      typeFilters.push(`m.msgtype IN (${msgtypePlaceholders})`);
      baseBind.push(...msgtypes);
    }
    if (includeSticker) {
      typeFilters.push("m.type = 'm.sticker'");
    }
    if (typeFilters.length > 0) {
      filters.push(`(${typeFilters.join(' OR ')})`);
    }
  }

  let paginationClause = '';
  let paginationBind: Array<string | number> = [];
  let sortClause = 'm.origin_server_ts DESC, m.event_id DESC';
  let limitOffsetClause = 'LIMIT ?';
  let limitOffsetBind: Array<string | number> = [limit];

  if (orderBy === 'rank') {
    const offset = pageToken ? parseInt(pageToken, 10) : 0;
    if (useFullTextSearch) {
      sortClause = 'bm25(messages_fts) ASC, m.origin_server_ts DESC, m.event_id DESC';
      limitOffsetClause = 'LIMIT ? OFFSET ?';
      limitOffsetBind = [limit, Number.isNaN(offset) ? 0 : offset];
    }
  } else if (orderBy === 'oldest') {
    sortClause = 'm.origin_server_ts ASC, m.event_id ASC';
    if (pageToken) {
      try {
        const parsed = JSON.parse(pageToken) as { ts?: number; eventId?: string };
        if (typeof parsed.ts === 'number' && typeof parsed.eventId === 'string') {
          paginationClause =
            ' AND (m.origin_server_ts > ? OR (m.origin_server_ts = ? AND m.event_id > ?))';
          paginationBind = [parsed.ts, parsed.ts, parsed.eventId];
        }
      } catch {
        // ignore invalid cursor token and continue from the beginning
      }
    }
  } else if (pageToken) {
    try {
      const parsed = JSON.parse(pageToken) as { ts?: number; eventId?: string };
      if (typeof parsed.ts === 'number' && typeof parsed.eventId === 'string') {
        paginationClause =
          ' AND (m.origin_server_ts < ? OR (m.origin_server_ts = ? AND m.event_id < ?))';
        paginationBind = [parsed.ts, parsed.ts, parsed.eventId];
      }
    } catch {
      // ignore invalid cursor token and continue from the beginning
    }
  }

  const filteredBind = [...baseBind, ...paginationBind];

  const countRows = query(
    `SELECT COUNT(*) FROM messages m
     ${useFullTextSearch ? 'JOIN messages_fts f ON f.rowid = m.rowid' : ''}
     WHERE ${filters.join(' AND ')};`,
    baseBind
  );
  const total = (countRows[0]?.[0] as number) ?? 0;

  const resultRows = query(
    `SELECT m.event_id, m.room_id, m.sender, m.origin_server_ts, m.type, m.msgtype,
            m.body, m.formatted_body, m.mentions_room, m.mentions_user, m.mention_user_ids,
            m.thread_root_id, m.reply_to_event_id, m.relation_type
     FROM messages m
     ${useFullTextSearch ? 'JOIN messages_fts f ON f.rowid = m.rowid' : ''}
     WHERE ${filters.join(' AND ')}${paginationClause}
     ORDER BY ${sortClause}
     ${limitOffsetClause};`,
    [...filteredBind, ...limitOffsetBind]
  );

  const results: StoredMessage[] = resultRows.map((row: any[]) => ({
    event_id: row[0] as string,
    room_id: row[1] as string,
    sender: row[2] as string,
    origin_server_ts: row[3] as number,
    type: row[4] as string,
    msgtype: row[5] as string | null,
    body: row[6] as string | null,
    formatted_body: row[7] as string | null,
    mentions_room: row[8] as number,
    mentions_user: row[9] as number,
    mention_user_ids: row[10] as string | null,
    thread_root_id: row[11] as string | null,
    reply_to_event_id: row[12] as string | null,
    relation_type: row[13] as string | null,
  }));

  return { results, total };
}

function searchCount(
  roomIds: string[],
  searchQuery: string,
  senders?: string[],
  mentionedUser?: boolean,
  mentionedRoom?: boolean,
  hasTypes?: string[],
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
    hasTypes,
    afterTs,
    beforeTs
  ).total;
}

function searchSenders(roomIds: string[], senderQuery: string | undefined, limit: number): string[] {
  if (roomIds.length === 0) {
    return [];
  }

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
     FROM messages
     WHERE ${whereClause}
     GROUP BY sender
     ORDER BY MAX(origin_server_ts) DESC, sender ASC
     LIMIT ?;`,
    bind
  );

  return rows.map((row) => row[0] as string);
}

function listMentions(
  roomId: string,
  limit: number,
  offset: number
): { results: StoredMessage[]; total: number } {
  const countRows = query(
    `SELECT COUNT(*)
     FROM messages
     WHERE room_id = ? AND mentions_user = 1;`,
    [roomId]
  );
  const total = (countRows[0]?.[0] as number) ?? 0;

  const resultRows = query(
    `SELECT event_id, room_id, sender, origin_server_ts, type, msgtype,
            body, formatted_body, mentions_room, mentions_user, mention_user_ids,
            thread_root_id, reply_to_event_id, relation_type
     FROM messages
     WHERE room_id = ? AND mentions_user = 1
     ORDER BY origin_server_ts DESC
     LIMIT ? OFFSET ?;`,
    [roomId, limit, offset]
  );

  const results: StoredMessage[] = resultRows.map((row: any[]) => ({
    event_id: row[0] as string,
    room_id: row[1] as string,
    sender: row[2] as string,
    origin_server_ts: row[3] as number,
    type: row[4] as string,
    msgtype: row[5] as string | null,
    body: row[6] as string | null,
    formatted_body: row[7] as string | null,
    mentions_room: row[8] as number,
    mentions_user: row[9] as number,
    mention_user_ids: row[10] as string | null,
    thread_root_id: row[11] as string | null,
    reply_to_event_id: row[12] as string | null,
    relation_type: row[13] as string | null,
  }));

  return { results, total };
}

function getStoredMessage(roomId: string, eventId: string): StoredMessage | null {
  const rows = query(
    `SELECT event_id, room_id, sender, origin_server_ts, type, msgtype,
            body, formatted_body, mentions_room, mentions_user, mention_user_ids,
            thread_root_id, reply_to_event_id, relation_type
     FROM messages
     WHERE room_id = ? AND event_id = ?
     LIMIT 1;`,
    [roomId, eventId]
  );
  if (rows.length === 0) return null;

  const row = rows[0];
  return {
    event_id: row[0] as string,
    room_id: row[1] as string,
    sender: row[2] as string,
    origin_server_ts: row[3] as number,
    type: row[4] as string,
    msgtype: row[5] as string | null,
    body: row[6] as string | null,
    formatted_body: row[7] as string | null,
    mentions_room: row[8] as number,
    mentions_user: row[9] as number,
    mention_user_ids: row[10] as string | null,
    thread_root_id: row[11] as string | null,
    reply_to_event_id: row[12] as string | null,
    relation_type: row[13] as string | null,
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
  if (rows.length === 0) return null;
  return rows[0][0] as BackfillJobStatus;
}

function getRoomStatus(roomId: string): RoomIndexStatus | null {
  const rows = query(
    `SELECT room_id, backfetch_enabled, backward_token, is_backward_complete,
            sync_head_event_id, newest_indexed_ts, oldest_indexed_ts, event_count
     FROM rooms WHERE room_id = ?;`,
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

  const rooms = rows
    .map((row) => getRoomStatus(row[0] as string))
    .filter((status): status is RoomIndexStatus => status !== null);

  return { rooms, total };
}

function hasEvent(roomId: string, eventId: string): boolean {
  const rows = query('SELECT 1 FROM messages WHERE event_id = ? AND room_id = ? LIMIT 1;', [
    eventId,
    roomId,
  ]);
  return rows.length > 0;
}

function getEventTimestamp(roomId: string, eventId: string): number | null {
  const rows = query(
    'SELECT origin_server_ts FROM messages WHERE event_id = ? AND room_id = ? LIMIT 1;',
    [eventId, roomId]
  );
  if (rows.length === 0) return null;
  return (rows[0]?.[0] as number | null | undefined) ?? null;
}

function hasActiveGapJob(roomId: string): boolean {
  const rows = query(
    `SELECT 1 FROM backfill_jobs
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
         SELECT job_id FROM backfill_jobs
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
    `SELECT 1 FROM backfill_jobs
     WHERE room_id = ? AND kind = 'main'
     LIMIT 1;`,
    [roomId]
  );
  if (existing.length > 0) return;

  const syncHeadRows = query('SELECT sync_head_event_id FROM rooms WHERE room_id = ?;', [roomId]);
  const syncHead = (syncHeadRows[0]?.[0] as string | null | undefined) ?? null;
  const ts = now();
  run(
    `INSERT INTO backfill_jobs
       (room_id, kind, status, from_event_id, to_event_id, resume_token, retry_at, failure_count, created_at, updated_at)
     VALUES (?, 'main', 'pending', ?, NULL, NULL, NULL, 0, ?, ?);`,
    [roomId, syncHead, ts, ts]
  );

  run('UPDATE rooms SET is_backward_complete = 0 WHERE room_id = ?;', [roomId]);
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
      run('UPDATE rooms SET backfetch_enabled = 0 WHERE room_id = ?;', [roomId]);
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
      run('UPDATE rooms SET sync_head_event_id = ? WHERE room_id = ?;', [latestEventId, roomId]);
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

    run('UPDATE rooms SET backfetch_enabled = 1 WHERE room_id = ?;', [roomId]);

    commitTransaction();
  } catch (err) {
    rollbackTransaction();
    throw err;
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
       is_backward_complete = ?
     WHERE room_id = ?;`,
    [backwardToken, oldestTs, oldestTs, fullyBackfilled ? 1 : 0, roomId]
  );
}

function setSyncHead(roomId: string, eventId: string): void {
  run('UPDATE rooms SET sync_head_event_id = ? WHERE room_id = ?;', [eventId, roomId]);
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
    const previousSyncHeadTs = previousSyncHead
      ? getEventTimestamp(roomId, previousSyncHead)
      : null;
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
          `INSERT INTO backfill_jobs
             (room_id, kind, status, from_event_id, to_event_id, resume_token, retry_at, failure_count, created_at, updated_at)
           VALUES (?, 'gap', 'pending', ?, ?, ?, NULL, 0, ?, ?);`,
          [roomId, oldestEventId, previousSyncHead, resumeToken, ts, ts]
        );
        pruneCompletedGapJobs(roomId);
      }
    }

    if (backfetchEnabled) {
      run('UPDATE rooms SET sync_head_event_id = ? WHERE room_id = ?;', [newestEventId, roomId]);
    }

    commitTransaction();
  } catch (err) {
    rollbackTransaction();
    throw err;
  }
}

function mapBackfillJobRow(row: any[]): BackfillJob {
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
    lastError: (row[10] as string | null) ?? null,
    createdAt: (row[11] as number) ?? 0,
    updatedAt: (row[12] as number) ?? 0,
  };
}

function listRoomBackfillJobs(roomId: string): BackfillJob[] {
  const rows = query(
    `SELECT job_id, room_id, kind, status, from_event_id, to_event_id, resume_token, retry_at,
            failure_count, processed_event_count, last_error, created_at, updated_at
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
  } catch (err) {
    rollbackTransaction();
    throw err;
  }
}

function updateBackfillJobProgress(
  jobId: number,
  resumeToken: string | null,
  processedCountDelta = 0
): void {
  const processedDelta = Math.max(0, processedCountDelta);
  run(
    `UPDATE backfill_jobs
     SET resume_token = ?, status = 'running', retry_at = NULL,
         processed_event_count = processed_event_count + ?, updated_at = ?
     WHERE job_id = ? AND status = 'running';`,
    [resumeToken, processedDelta, now(), jobId]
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
      run('UPDATE rooms SET is_backward_complete = 1 WHERE room_id = ?;', [roomId]);
    }

    commitTransaction();
  } catch (err) {
    rollbackTransaction();
    throw err;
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
  run('DELETE FROM messages WHERE room_id = ?;', [roomId]);
  run('DELETE FROM backfill_jobs WHERE room_id = ?;', [roomId]);
  run('DELETE FROM rooms WHERE room_id = ?;', [roomId]);
}

function deleteDatabase(): void {
  if (db) {
    db.exec('DELETE FROM messages;');
    db.exec('DELETE FROM backfill_jobs;');
    db.exec('DELETE FROM rooms;');
    db.exec('DELETE FROM meta;');
    db.close();
    db = null;
  }
}

function close(): void {
  if (db) {
    db.close();
    db = null;
  }
}

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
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

      case 'updateEventBody':
        updateEventBody(msg.eventId, msg.body, msg.formattedBody);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'search': {
        const searchResult = search(
          msg.roomIds,
          msg.query,
          msg.orderBy,
          msg.limit,
          msg.pageToken,
          msg.senders,
          msg.mentionedUser,
          msg.mentionedRoom,
          msg.hasTypes,
          msg.afterTs,
          msg.beforeTs
        );
        send({
          id: msg.id,
          type: 'searchResults',
          results: searchResult.results,
          total: searchResult.total,
        });
        break;
      }

      case 'searchCount': {
        const count = searchCount(
          msg.roomIds,
          msg.query,
          msg.senders,
          msg.mentionedUser,
          msg.mentionedRoom,
          msg.hasTypes,
          msg.afterTs,
          msg.beforeTs
        );
        send({ id: msg.id, type: 'countResult', count });
        break;
      }

      case 'searchSenders': {
        const senders = searchSenders(msg.roomIds, msg.query, msg.limit);
        send({ id: msg.id, type: 'senderResults', senders });
        break;
      }

      case 'listMentions': {
        const mentionResult = listMentions(msg.roomId, msg.limit, msg.offset);
        send({
          id: msg.id,
          type: 'mentionResults',
          results: mentionResult.results,
          total: mentionResult.total,
        });
        break;
      }

      case 'getStoredMessage': {
        const message = getStoredMessage(msg.roomId, msg.eventId);
        send({ id: msg.id, type: 'storedMessage', message });
        break;
      }

      case 'getRoomStatus': {
        const status = getRoomStatus(msg.roomId);
        send({ id: msg.id, type: 'roomStatus', status });
        break;
      }

      case 'listIndexedRooms': {
        const { rooms, total } = listIndexedRooms(msg.limit, msg.offset);
        send({ id: msg.id, type: 'indexedRooms', rooms, total });
        break;
      }

      case 'hasEvent': {
        const exists = hasEvent(msg.roomId, msg.eventId);
        send({ id: msg.id, type: 'ok', value: exists });
        break;
      }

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

      case 'listRoomBackfillJobs': {
        const jobs = listRoomBackfillJobs(msg.roomId);
        send({ id: msg.id, type: 'backfillJobs', jobs });
        break;
      }

      case 'claimNextBackfillJob': {
        const job = claimNextBackfillJob();
        send({ id: msg.id, type: 'backfillJob', job });
        break;
      }

      case 'updateBackfillJobProgress':
        updateBackfillJobProgress(msg.jobId, msg.resumeToken, msg.processedCountDelta ?? 0);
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
        sendError((msg as any).id, 'Unknown message type');
    }
  } catch (err) {
    sendError(msg.id, err instanceof Error ? err.message : String(err));
  }
};
