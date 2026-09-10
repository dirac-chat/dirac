/* eslint-disable no-await-in-loop, no-restricted-syntax */
import type { CooperativeSearch, SqlQuery } from './cooperativeSearch';
import type { IndexedMentionPage, MentionCursor } from './types';
import { canSearchMentionNames, nameMentionFtsQuery } from './nameMentionsQuery';
import { matchesRecentMention } from '../../notifications/mentions';

// Verification runs inside the worker; only result pointers cross the boundary.
export async function indexedMentionPage(
  query: SqlQuery,
  engine: CooperativeSearch,
  roomId: string,
  userId: string,
  names: string[],
  limit?: number,
  cursor?: MentionCursor,
  signal?: AbortSignal
): Promise<IndexedMentionPage> {
  signal?.throwIfAborted();
  if (!canSearchMentionNames(names)) throw new Error('These names require a history scan');
  const size = Math.max(1, Math.min(100, limit ?? 20));
  const pause = async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    signal?.throwIfAborted();
  };
  const verify = async (ids: number[]) => {
    const accepted: number[] = [];
    if (ids.length === 0) return accepted;
    const rows = query(
      `SELECT rowid,event_id,origin_server_ts,sender,effective_content_json FROM events NOT INDEXED
      WHERE room_id=? AND rowid IN (${ids.map(() => '?').join(',')})`,
      [roomId, ...ids]
    );
    let started = performance.now();
    for (const row of rows) {
      signal?.throwIfAborted();
      if (row[3] !== userId && matchesRecentMention(JSON.parse(row[4] as string), userId, names)) {
        accepted.push(row[0] as number);
      }
      if (performance.now() - started >= 8) {
        await pause();
        started = performance.now();
      }
    }
    return accepted;
  };
  const explicit = async () => {
    const ids: number[] = [];
    let position = cursor;
    while (ids.length < size + 1) {
      const rows = query(
        `SELECT rowid,origin_server_ts,event_id FROM events INDEXED BY idx_events_mentions_ts_id
        WHERE room_id=? AND mentions_user=1
        ${position ? 'AND (origin_server_ts,event_id)<(?,?)' : ''}
        ORDER BY origin_server_ts DESC,event_id DESC LIMIT 64`,
        [roomId, ...(position ? [position.ts, position.eventId] : [])]
      );
      const accepted = new Set(await verify(rows.map((row) => row[0] as number)));
      ids.push(
        ...rows.filter((row) => accepted.has(row[0] as number)).map((row) => row[0] as number)
      );
      if (rows.length < 64) break;
      const last = rows[rows.length - 1];
      position = { ts: last[1] as number, eventId: last[2] as string };
      await pause();
    }
    return ids.slice(0, size + 1);
  };
  const fts = nameMentionFtsQuery(names);
  // Keep both branches alive in the job registry until both have settled, even
  // when cancellation/error stops one first (database close waits on this job).
  const [explicitResult, nameResult] = await Promise.allSettled([
    explicit(),
    fts
      ? engine.page(
          {
            roomIds: [roomId],
            query: fts,
            limit: size + 1,
            pageToken: cursor ? JSON.stringify(cursor) : undefined,
          },
          signal,
          verify
        )
      : Promise.resolve({ ids: [], hasMore: false }),
  ]);
  if (explicitResult.status === 'rejected') throw explicitResult.reason;
  if (nameResult.status === 'rejected') throw nameResult.reason;
  const explicitIds = explicitResult.value;
  const namePage = nameResult.value;
  signal?.throwIfAborted();
  const ids = [...new Set([...explicitIds, ...namePage.ids])];
  const merged = (
    ids.length
      ? query(
          `SELECT event_id,origin_server_ts FROM events NOT INDEXED WHERE room_id=?
    AND rowid IN (${ids.map(() => '?').join(',')})`,
          [roomId, ...ids]
        )
      : []
  )
    .map((row) => ({ eventId: row[0] as string, originServerTs: row[1] as number }))
    .sort((a, b) => {
      if (a.originServerTs !== b.originServerTs) return b.originServerTs - a.originServerTs;
      if (a.eventId === b.eventId) return 0;
      return a.eventId < b.eventId ? 1 : -1;
    });
  const mentions = merged.slice(0, size);
  const last = mentions[mentions.length - 1];
  return {
    mentions,
    cursor: last ? { ts: last.originServerTs, eventId: last.eventId } : undefined,
    hasMore: merged.length > size || namePage.hasMore,
  };
}
