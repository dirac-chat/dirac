import type { SqlQuery } from './cooperativeSearch';
import type { MentionBatch, MentionCursor } from './types';

export function readMentionBatch(
  query: SqlQuery,
  session: string,
  roomId: string,
  limit: number,
  cursor?: MentionCursor,
  newerThan?: MentionCursor,
  expectedVersion?: string,
  scannedFrom: MentionCursor | undefined = cursor
): MentionBatch {
  const clock = query('SELECT value FROM mention_clock')[0][0] as number;
  const expectedEpoch = expectedVersion?.startsWith(`${session}:`)
    ? Number(expectedVersion.slice(session.length + 1))
    : NaN;
  let reset =
    expectedVersion !== undefined &&
    (!Number.isSafeInteger(expectedEpoch) ||
      expectedEpoch < Math.max(0, clock - 1024) ||
      expectedEpoch > clock);
  if (!reset && expectedVersion !== undefined) {
    const changed = query(
      `SELECT 1 FROM mention_changes WHERE room_id=? AND epoch>=?
      ${scannedFrom ? 'AND (ts,event_id)>=(?,?)' : ''} LIMIT 1`,
      [roomId, expectedEpoch, ...(scannedFrom ? [scannedFrom.ts, scannedFrom.eventId] : [])]
    );
    reset = changed.length > 0;
  }
  query('UPDATE mention_clock SET value=value+1');
  query('DELETE FROM mention_changes WHERE epoch<?', [clock - 1024]);
  const version = `${session}:${clock + 1}`;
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
  const page = rows.slice(0, size).map((row) => ({
    eventId: row[0] as string,
    originServerTs: row[1] as number,
    sender: row[2] as string,
    content: row[3] as string,
  }));
  const last = page[page.length - 1];
  return {
    hasOlder:
      !reset && newerThan && scannedFrom
        ? query(
            'SELECT 1 FROM events WHERE room_id=? AND (origin_server_ts,event_id)<(?,?) LIMIT 1',
            [roomId, scannedFrom.ts, scannedFrom.eventId]
          ).length > 0
        : undefined,
    rows: page,
    hasMore: rows.length > size,
    version,
    reset,
    cursor: last ? { ts: last.originServerTs, eventId: last.eventId } : undefined,
  };
}
