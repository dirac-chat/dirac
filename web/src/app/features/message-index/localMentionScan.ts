import type { SqlQuery } from './cooperativeSearch';
import type { MentionBatch, MentionCursor } from './types';

export function readMentionBatch(
  query: SqlQuery,
  session: string,
  roomId: string,
  limit: number,
  cursor?: MentionCursor,
  newerThan?: MentionCursor,
  expectedVersion?: string
): MentionBatch {
  const version = `${session}:${
    query('SELECT version FROM mention_versions WHERE room_id=?', [roomId])[0]?.[0] ?? 0
  }`;
  const reset = expectedVersion !== undefined && version !== expectedVersion;
  const filters = ['room_id=?'];
  const bind: (string | number)[] = [roomId];
  if (!reset && cursor) {
    filters.push('(origin_server_ts,event_id)<(?,?)');
    bind.push(cursor.ts, cursor.eventId);
  }
  if (!reset && newerThan) {
    filters.push('(origin_server_ts,event_id)>(?,?)');
    bind.push(newerThan.ts, newerThan.eventId);
  }
  const size = Math.min(1000, Math.max(1, limit));
  const rows = query(
    `SELECT event_id,origin_server_ts,sender,effective_content_json FROM events
    WHERE ${filters.join(' AND ')} ORDER BY origin_server_ts DESC,event_id DESC LIMIT ?`,
    [...bind, size + 1]
  );
  const page = rows
    .slice(0, size)
    .map((row) => ({
      eventId: row[0] as string,
      originServerTs: row[1] as number,
      sender: row[2] as string,
      content: row[3] as string,
    }));
  const last = page[page.length - 1];
  return {
    rows: page,
    hasMore: rows.length > size,
    version,
    reset,
    cursor: last ? { ts: last.originServerTs, eventId: last.eventId } : undefined,
  };
}
