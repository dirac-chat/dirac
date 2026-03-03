import sqlite3InitModule from '@sqlite.org/sqlite-wasm';

import { ALL_SCHEMA_SQL, SCHEMA_VERSION } from './schema';
import type {
  IndexableEvent,
  RoomIndexStatus,
  StoredMessage,
  WorkerRequest,
  WorkerResponse,
} from './types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any = null;
let persistentStorageAvailable = false;

function send(response: WorkerResponse) {
  self.postMessage(response);
}

function sendError(id: number, message: string) {
  send({ id, type: 'error', message });
}

/** Execute SQL, returning rows as arrays. */
function query(sql: string, bind?: any[]): any[][] {
  if (!db) throw new Error('DB not initialized');
  return db.exec({ sql, bind, returnValue: 'resultRows', rowMode: 'array' });
}

/** Execute SQL, no return value. */
function run(sql: string, bind?: any[]): void {
  if (!db) throw new Error('DB not initialized');
  db.exec({ sql, bind });
}

async function initDatabase(userId: string): Promise<void> {
  const sqlite3 = await sqlite3InitModule({
    locateFile: (file: string) => `/${file}`,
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

  // Set schema version
  const existing = query("SELECT value FROM meta WHERE key = 'schema_version';");
  if (existing.length === 0) {
    run("INSERT INTO meta (key, value) VALUES ('schema_version', ?);", [
      String(SCHEMA_VERSION),
    ]);
  }
}

function ensureRoom(roomId: string): void {
  run('INSERT OR IGNORE INTO rooms (room_id) VALUES (?);', [roomId]);
}

function indexEvents(events: IndexableEvent[]): void {
  if (events.length === 0) return;

  run('BEGIN TRANSACTION;');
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
    run('COMMIT;');
  } catch (e) {
    try { run('ROLLBACK;'); } catch { /* ignore rollback errors */ }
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

function updateEventBody(
  eventId: string,
  body: string,
  formattedBody?: string
): void {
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
  roomId: string,
  searchQuery: string,
  limit: number,
  offset: number
): { results: StoredMessage[]; total: number } {
  // Get total count
  const countRows = query(
    `SELECT COUNT(*) FROM messages m
     JOIN messages_fts f ON f.rowid = m.rowid
     WHERE m.room_id = ? AND messages_fts MATCH ?;`,
    [roomId, searchQuery]
  );
  const total = (countRows[0]?.[0] as number) ?? 0;

  // Get results with BM25 ranking
  const resultRows = query(
    `SELECT m.event_id, m.room_id, m.sender, m.origin_server_ts, m.type, m.msgtype,
            m.body, m.formatted_body, m.mentions_room, m.mentions_user, m.mention_user_ids,
            m.thread_root_id, m.reply_to_event_id, m.relation_type
     FROM messages m
     JOIN messages_fts f ON f.rowid = m.rowid
     WHERE m.room_id = ? AND messages_fts MATCH ?
     ORDER BY bm25(messages_fts) ASC, m.origin_server_ts DESC
     LIMIT ? OFFSET ?;`,
    [roomId, searchQuery, limit, offset]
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

function getRoomStatus(roomId: string): RoomIndexStatus | null {
  const rows = query(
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

function hasEvent(roomId: string, eventId: string): boolean {
  const rows = query(
    'SELECT 1 FROM messages WHERE event_id = ? AND room_id = ? LIMIT 1;',
    [eventId, roomId]
  );
  return rows.length > 0;
}

function setBackfetchEnabled(roomId: string, enabled: boolean): void {
  ensureRoom(roomId);
  run('UPDATE rooms SET backfetch_enabled = ? WHERE room_id = ?;', [
    enabled ? 1 : 0,
    roomId,
  ]);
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

function deleteRoomIndex(roomId: string): void {
  run('DELETE FROM messages WHERE room_id = ?;', [roomId]);
  run('DELETE FROM rooms WHERE room_id = ?;', [roomId]);
}

function deleteDatabase(): void {
  if (db) {
    db.exec('DELETE FROM messages;');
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

      case 'updateEventBody':
        updateEventBody(msg.eventId, msg.body, msg.formattedBody);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'search': {
        const searchResult = search(msg.roomId, msg.query, msg.limit, msg.offset);
        send({
          id: msg.id,
          type: 'searchResults',
          results: searchResult.results,
          total: searchResult.total,
        });
        break;
      }

      case 'getRoomStatus': {
        const status = getRoomStatus(msg.roomId);
        send({ id: msg.id, type: 'roomStatus', status });
        break;
      }

      case 'hasEvent': {
        const exists = hasEvent(msg.roomId, msg.eventId);
        send({ id: msg.id, type: 'ok', value: exists });
        break;
      }

      case 'setBackfetchEnabled':
        setBackfetchEnabled(msg.roomId, msg.enabled);
        send({ id: msg.id, type: 'ok' });
        break;

      case 'updateRoomProgress':
        updateRoomProgress(
          msg.roomId,
          msg.backwardToken,
          msg.oldestTs,
          msg.fullyBackfilled
        );
        send({ id: msg.id, type: 'ok' });
        break;

      case 'setSyncHead':
        setSyncHead(msg.roomId, msg.eventId);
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
        sendError((msg as any).id, `Unknown message type`);
    }
  } catch (err) {
    sendError(msg.id, err instanceof Error ? err.message : String(err));
  }
};
