// @ts-expect-error - no type declarations for wa-sqlite
import SQLiteESMFactory from 'wa-sqlite/dist/wa-sqlite-async.mjs';
// @ts-expect-error - no type declarations for wa-sqlite
import { Factory, SQLITE_ROW } from 'wa-sqlite/src/sqlite-api.js';
// @ts-expect-error - no type declarations
import { IDBBatchAtomicVFS } from 'wa-sqlite/src/examples/IDBBatchAtomicVFS.js';

import { ALL_SCHEMA_SQL, SCHEMA_VERSION } from './schema';
import type {
  IndexableEvent,
  RoomIndexStatus,
  StoredMessage,
  WorkerRequest,
  WorkerResponse,
} from './types';

let sqlite3: ReturnType<typeof Factory> | null = null;
let db: number | null = null;

function send(response: WorkerResponse) {
  self.postMessage(response);
}

function sendError(id: number, message: string) {
  send({ id, type: 'error', message });
}

async function exec(sql: string, params: any[] = []): Promise<any[][]> {
  if (!sqlite3 || db === null) throw new Error('DB not initialized');

  const rows: any[][] = [];
  const str = sqlite3.str_new(db, sql);
  try {
    const prepared = await sqlite3.prepare_v2(db, sqlite3.str_value(str));
    if (!prepared) return rows;
    const stmt = prepared.stmt;
    try {
      if (params.length > 0) {
        sqlite3.reset(stmt);
        for (let i = 0; i < params.length; i++) {
          const val = params[i];
          if (val === null || val === undefined) {
            sqlite3.bind(stmt, i + 1, null);
          } else if (typeof val === 'number') {
            sqlite3.bind(stmt, i + 1, val);
          } else if (typeof val === 'string') {
            sqlite3.bind(stmt, i + 1, val);
          } else {
            sqlite3.bind(stmt, i + 1, val);
          }
        }
      }

      const columns = sqlite3.column_count(stmt);
      while ((await sqlite3.step(stmt)) === SQLITE_ROW) {
        const row: any[] = [];
        for (let i = 0; i < columns; i++) {
          row.push(sqlite3.column(stmt, i));
        }
        rows.push(row);
      }
    } finally {
      await sqlite3.finalize(stmt);
    }
  } finally {
    sqlite3.str_finish(str);
  }

  return rows;
}

async function execMulti(sql: string): Promise<void> {
  if (!sqlite3 || db === null) throw new Error('DB not initialized');

  const statements = sql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const statement of statements) {
    await exec(`${statement};`);
  }
}

async function initDatabase(userId: string): Promise<void> {
  const module = await SQLiteESMFactory();
  sqlite3 = Factory(module);

  const vfsName = `cinny-msg-index`;
  const vfs = new IDBBatchAtomicVFS(vfsName);
  await vfs.isReady;
  sqlite3.vfs_register(vfs, true);

  const dbPath = `/${vfsName}/${userId.replace(/[^a-zA-Z0-9@._-]/g, '_')}.db`;
  db = await sqlite3.open_v2(dbPath);

  await exec('PRAGMA journal_mode=WAL;');

  for (const sql of ALL_SCHEMA_SQL) {
    await execMulti(sql);
  }

  // Set schema version
  const existing = await exec("SELECT value FROM meta WHERE key = 'schema_version';");
  if (existing.length === 0) {
    await exec("INSERT INTO meta (key, value) VALUES ('schema_version', ?);", [
      String(SCHEMA_VERSION),
    ]);
  }
}

function ensureRoom(roomId: string): Promise<void> {
  return exec('INSERT OR IGNORE INTO rooms (room_id) VALUES (?);', [roomId]).then(() => {});
}

async function indexEvents(events: IndexableEvent[]): Promise<void> {
  if (events.length === 0) return;

  await exec('BEGIN TRANSACTION;');
  try {
    for (const evt of events) {
      await ensureRoom(evt.roomId);

      await exec(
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
      await exec(
        `UPDATE rooms SET
           event_count = (SELECT COUNT(*) FROM messages WHERE room_id = ?),
           newest_indexed_ts = MAX(COALESCE(newest_indexed_ts, 0), ?),
           oldest_indexed_ts = MIN(COALESCE(oldest_indexed_ts, ?), ?)
         WHERE room_id = ?;`,
        [evt.roomId, evt.originServerTs, evt.originServerTs, evt.originServerTs, evt.roomId]
      );
    }
    await exec('COMMIT;');
  } catch (e) {
    await exec('ROLLBACK;');
    throw e;
  }
}

async function deleteEvent(roomId: string, eventId: string): Promise<void> {
  await exec('DELETE FROM messages WHERE event_id = ? AND room_id = ?;', [eventId, roomId]);
  await exec(
    'UPDATE rooms SET event_count = (SELECT COUNT(*) FROM messages WHERE room_id = ?) WHERE room_id = ?;',
    [roomId, roomId]
  );
}

async function updateEventBody(
  eventId: string,
  body: string,
  formattedBody?: string
): Promise<void> {
  if (formattedBody !== undefined) {
    await exec('UPDATE messages SET body = ?, formatted_body = ? WHERE event_id = ?;', [
      body,
      formattedBody,
      eventId,
    ]);
  } else {
    await exec('UPDATE messages SET body = ? WHERE event_id = ?;', [body, eventId]);
  }
}

async function search(
  roomId: string,
  query: string,
  limit: number,
  offset: number
): Promise<{ results: StoredMessage[]; total: number }> {
  // Get total count
  const countRows = await exec(
    `SELECT COUNT(*) FROM messages m
     JOIN messages_fts f ON f.rowid = m.rowid
     WHERE m.room_id = ? AND messages_fts MATCH ?;`,
    [roomId, query]
  );
  const total = (countRows[0]?.[0] as number) ?? 0;

  // Get results with BM25 ranking
  const resultRows = await exec(
    `SELECT m.event_id, m.room_id, m.sender, m.origin_server_ts, m.type, m.msgtype,
            m.body, m.formatted_body, m.mentions_room, m.mentions_user, m.mention_user_ids,
            m.thread_root_id, m.reply_to_event_id, m.relation_type
     FROM messages m
     JOIN messages_fts f ON f.rowid = m.rowid
     WHERE m.room_id = ? AND messages_fts MATCH ?
     ORDER BY bm25(messages_fts) ASC, m.origin_server_ts DESC
     LIMIT ? OFFSET ?;`,
    [roomId, query, limit, offset]
  );

  const results: StoredMessage[] = resultRows.map((row) => ({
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

async function getRoomStatus(roomId: string): Promise<RoomIndexStatus | null> {
  const rows = await exec(
    `SELECT room_id, backfetch_enabled, backward_token, is_backward_complete,
            sync_head_event_id, newest_indexed_ts, oldest_indexed_ts, event_count
     FROM rooms WHERE room_id = ?;`,
    [roomId]
  );

  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    roomId: row[0] as string,
    backfetchEnabled: (row[1] as number) === 1,
    backwardToken: row[2] as string | null,
    isBackwardComplete: (row[3] as number) === 1,
    syncHeadEventId: row[4] as string | null,
    newestIndexedTs: row[5] as number | null,
    oldestIndexedTs: row[6] as number | null,
    eventCount: row[7] as number,
  };
}

async function hasEvent(roomId: string, eventId: string): Promise<boolean> {
  const rows = await exec(
    'SELECT 1 FROM messages WHERE event_id = ? AND room_id = ? LIMIT 1;',
    [eventId, roomId]
  );
  return rows.length > 0;
}

async function setBackfetchEnabled(roomId: string, enabled: boolean): Promise<void> {
  await ensureRoom(roomId);
  await exec('UPDATE rooms SET backfetch_enabled = ? WHERE room_id = ?;', [enabled ? 1 : 0, roomId]);
}

async function updateRoomProgress(
  roomId: string,
  backwardToken: string,
  oldestTs: number,
  fullyBackfilled: boolean
): Promise<void> {
  await exec(
    `UPDATE rooms SET
       backward_token = ?,
       oldest_indexed_ts = MIN(COALESCE(oldest_indexed_ts, ?), ?),
       is_backward_complete = ?
     WHERE room_id = ?;`,
    [backwardToken, oldestTs, oldestTs, fullyBackfilled ? 1 : 0, roomId]
  );
}

async function setSyncHead(roomId: string, eventId: string): Promise<void> {
  await exec('UPDATE rooms SET sync_head_event_id = ? WHERE room_id = ?;', [eventId, roomId]);
}

async function deleteRoomIndex(roomId: string): Promise<void> {
  await exec('DELETE FROM messages WHERE room_id = ?;', [roomId]);
  await exec('DELETE FROM rooms WHERE room_id = ?;', [roomId]);
}

async function deleteDatabase(): Promise<void> {
  if (sqlite3 && db !== null) {
    await exec('DELETE FROM messages;');
    await exec('DELETE FROM rooms;');
    await exec('DELETE FROM meta;');
    await sqlite3.close(db);
    db = null;
  }
}

async function close(): Promise<void> {
  if (sqlite3 && db !== null) {
    await sqlite3.close(db);
    db = null;
  }
}

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'init':
        await initDatabase(msg.userId);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'indexEvents':
        await indexEvents(msg.events);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'deleteEvent':
        await deleteEvent(msg.roomId, msg.eventId);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'updateEventBody':
        await updateEventBody(msg.eventId, msg.body, msg.formattedBody);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'search': {
        const searchResult = await search(msg.roomId, msg.query, msg.limit, msg.offset);
        send({
          id: msg.id,
          type: 'searchResults',
          results: searchResult.results,
          total: searchResult.total,
        });
        break;
      }

      case 'getRoomStatus': {
        const status = await getRoomStatus(msg.roomId);
        send({ id: msg.id, type: 'roomStatus', status });
        break;
      }

      case 'hasEvent': {
        const exists = await hasEvent(msg.roomId, msg.eventId);
        send({ id: msg.id, type: 'ok', value: exists });
        break;
      }

      case 'setBackfetchEnabled':
        await setBackfetchEnabled(msg.roomId, msg.enabled);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'updateRoomProgress':
        await updateRoomProgress(
          msg.roomId,
          msg.backwardToken,
          msg.oldestTs,
          msg.fullyBackfilled
        );
        send({ id: msg.id, type: 'ok' });
        break;

      case 'setSyncHead':
        await setSyncHead(msg.roomId, msg.eventId);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'deleteRoomIndex':
        await deleteRoomIndex(msg.roomId);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'deleteDatabase':
        await deleteDatabase();
        send({ id: msg.id, type: 'ok' });
        break;

      case 'close':
        await close();
        send({ id: msg.id, type: 'ok' });
        break;

      default:
        sendError((msg as any).id, `Unknown message type`);
    }
  } catch (err) {
    sendError(msg.id, err instanceof Error ? err.message : String(err));
  }
};
