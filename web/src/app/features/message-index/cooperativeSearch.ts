/* eslint-disable no-await-in-loop, no-restricted-syntax, no-continue, no-nested-ternary, no-loop-func */
import { buildSearchFilter } from './searchFilters';
import { normalizeIndexQuery } from './searchText';
import type { SearchOptions } from './types';

export type SqlQuery = (sql: string, bind?: (string | number)[]) => unknown[][];
type Candidate = { rowId: number; ts: number; eventId: string };
type PageOptions = SearchOptions & { orderBy?: string; pageToken?: string; limit: number };
const BATCH = 256;
const placeholders = (ids: number[]) => ids.map(() => '?').join(',');

// Temporary triggers observe committed writes on this connection. Count jobs
// reconcile changed rows instead of restarting forever during continuous backfill.
export function installSearchTracking(query: SqlQuery) {
  query('CREATE TEMP TABLE search_tracking(active INTEGER NOT NULL)');
  query('INSERT INTO search_tracking VALUES (0)');
  query(
    'CREATE TEMP TABLE search_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_rowid INTEGER)'
  );
  query('CREATE TEMP TABLE mention_clock(value INTEGER NOT NULL)');
  query('INSERT INTO mention_clock VALUES (0)');
  query(
    'CREATE TEMP TABLE mention_changes(room_id TEXT, epoch INTEGER, ts INTEGER, event_id TEXT, PRIMARY KEY(room_id,epoch))'
  );
  query('CREATE INDEX temp.mention_changes_epoch ON mention_changes(epoch)');
  for (const [table, key] of [
    ['events', 'rowid'],
    ['event_mentions', 'event_id'],
    ['event_urls', 'event_id'],
    ['event_reactions', 'target_event_id'],
    ['event_reaction_summary', 'target_event_id'],
  ]) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      const refs =
        operation === 'UPDATE' ? ['old', 'new'] : [operation === 'DELETE' ? 'old' : 'new'];
      const writes = refs
        .map((ref) =>
          table === 'events'
            ? `INSERT INTO search_changes(event_rowid) VALUES (${ref}.rowid);`
            : `INSERT INTO search_changes(event_rowid) SELECT rowid FROM events WHERE event_id=${ref}.${key};`
        )
        .join('\n');
      query(`CREATE TEMP TRIGGER track_${table}_${operation} AFTER ${operation} ON main.${table}
        WHEN (SELECT active FROM search_tracking)>0 BEGIN ${writes} END`);
    }
  }
  for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
    const ref = operation === 'DELETE' ? 'old' : 'new';
    const condition =
      operation === 'INSERT'
        ? 'new.origin_server_ts <= (SELECT MAX(origin_server_ts) FROM events WHERE room_id=new.room_id AND rowid<>new.rowid)'
        : operation === 'UPDATE'
        ? 'old.effective_content_json IS NOT new.effective_content_json OR old.sender IS NOT new.sender OR old.event_id IS NOT new.event_id OR old.origin_server_ts IS NOT new.origin_server_ts OR old.room_id IS NOT new.room_id'
        : '1';
    const record = (name: string) => `INSERT INTO mention_changes VALUES (${name}.room_id,
      (SELECT value FROM mention_clock),${name}.origin_server_ts,${name}.event_id)
      ON CONFLICT(room_id,epoch) DO UPDATE SET ts=excluded.ts,event_id=excluded.event_id
      WHERE (excluded.ts,excluded.event_id)>(ts,event_id);`;
    query(`CREATE TEMP TRIGGER mentions_${operation} AFTER ${operation} ON main.events
      WHEN ${condition} BEGIN ${record(ref)} ${operation === 'UPDATE' ? record('old') : ''} END`);
  }
}

export class CooperativeSearch {
  private activeCounts = new Map<number, number>();

  private nextCount = 0;

  private query: SqlQuery;

  private yieldWork: (count?: boolean) => Promise<void>;

  constructor(
    query: SqlQuery,
    yieldWork = (count = false) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, count ? 2 : 0);
      })
  ) {
    this.query = query;
    this.yieldWork = yieldWork;
  }

  private async pause(signal?: AbortSignal, count = false) {
    await this.yieldWork(count);
    signal?.throwIfAborted();
  }

  private matching(options: SearchOptions, ids: number[], alreadyMatched = false, pointers = true) {
    if (ids.length === 0 || options.roomIds.length === 0) return [];
    const filter = buildSearchFilter(alreadyMatched ? { ...options, query: '' } : options);
    // A bounded rowid set prevents the room-first planner from visiting all history.
    const covering =
      !pointers &&
      !options.senders?.length &&
      !options.mentionedUser &&
      !options.mentionedRoom &&
      !options.mentionedUserIds?.length &&
      !options.domains?.length &&
      !options.hasTypes?.length &&
      !options.reactions?.predicates.length &&
      !Number.isFinite(options.afterTs) &&
      !Number.isFinite(options.beforeTs);
    const events =
      covering || (alreadyMatched && options.roomIds.length <= 8)
        ? 'events e INDEXED BY idx_events_room_rowid'
        : 'events e NOT INDEXED';
    const from = filter.useFullTextSearch
      ? `${events} CROSS JOIN events_fts ON events_fts.rowid=e.rowid`
      : events;
    return this.query(
      `SELECT e.rowid${pointers ? ',e.origin_server_ts,e.event_id' : ''} FROM ${from}
      WHERE e.rowid IN (${placeholders(ids)}) AND ${filter.where}`,
      [...ids, ...filter.bind]
    ).map((row) => ({
      rowId: row[0] as number,
      ts: row[1] as number,
      eventId: row[2] as string,
    }));
  }

  private ftsBatch(options: SearchOptions, cursor: number, size = BATCH) {
    return this.query(
      `SELECT rowid FROM events_fts
      WHERE events_fts MATCH ? AND rowid > ? ORDER BY rowid LIMIT ?`,
      [normalizeIndexQuery(options.query), cursor, size]
    );
  }

  private static scopes(options: SearchOptions) {
    return [...new Set(options.roomIds)].flatMap<{ roomId: string; sender?: string }>((roomId) =>
      options.senders?.length
        ? [...new Set(options.senders)].map((sender) => ({ roomId, sender }))
        : [{ roomId }]
    );
  }

  private scopeBatch(
    options: SearchOptions,
    scope: { roomId: string; sender?: string },
    cursor: { ts: number; eventId: string } | undefined,
    oldest: boolean,
    size: number
  ): Candidate[] {
    const bind: (string | number)[] = [scope.roomId];
    const filters = ['room_id=?'];
    if (scope.sender !== undefined) {
      filters.push('sender=?');
      bind.push(scope.sender);
    }
    if (cursor) {
      filters.push(`(origin_server_ts,event_id) ${oldest ? '>' : '<'} (?,?)`);
      bind.push(cursor.ts, cursor.eventId);
    }
    if (Number.isFinite(options.afterTs)) {
      filters.push('origin_server_ts>=?');
      bind.push(options.afterTs as number);
    }
    if (Number.isFinite(options.beforeTs)) {
      filters.push('origin_server_ts<=?');
      bind.push(options.beforeTs as number);
    }
    return this.query(
      `SELECT rowid,origin_server_ts,event_id FROM events
      WHERE ${filters.join(' AND ')} ORDER BY origin_server_ts ${
        oldest ? 'ASC' : 'DESC'
      },event_id ${oldest ? 'ASC' : 'DESC'} LIMIT ?`,
      [...bind, size]
    ).map((row) => ({
      rowId: row[0] as number,
      ts: row[1] as number,
      eventId: row[2] as string,
    }));
  }

  async count(options: SearchOptions, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    if (options.roomIds.length === 0) return 0;
    this.nextCount += 1;
    const key = this.nextCount;
    const startSeq = (this.query('SELECT MAX(seq) FROM search_changes')[0][0] as number) ?? 0;
    this.activeCounts.set(key, startSeq);
    this.query('UPDATE search_tracking SET active=active+1');
    const matched = new Set<number>();
    let cursor = 0;
    let size = BATCH;
    try {
      // This first yield lets an already queued result request run before any count work.
      await this.pause(signal, true);
      const scoped =
        !options.query.trim() ||
        !!options.senders?.length ||
        Number.isFinite(options.afterTs) ||
        Number.isFinite(options.beforeTs);
      const sparse = scoped && options.query.trim() ? this.ftsBatch(options, 0, 1024) : undefined;
      if (sparse && sparse.length < 1024) {
        // Broad dates/senders must not turn an absent or rare term into a history scan.
        for (let chunk = 0; chunk < sparse.length; chunk += BATCH) {
          this.matching(
            options,
            sparse.slice(chunk, chunk + BATCH).map((row) => row[0] as number),
            true,
            false
          ).forEach((row) => matched.add(row.rowId));
          await this.pause(signal, true);
        }
      } else if (scoped) {
        // Time/sender indexes bound the source before expensive FTS/facet checks.
        for (const scope of CooperativeSearch.scopes(options)) {
          let position: { ts: number; eventId: string } | undefined;
          for (;;) {
            const started = performance.now();
            const rows = this.scopeBatch(options, scope, position, true, size);
            this.matching(
              options,
              rows.map((row) => row.rowId),
              false,
              false
            ).forEach((row) => matched.add(row.rowId));
            if (rows.length < size) break;
            position = rows[rows.length - 1];
            size =
              performance.now() - started < 8
                ? Math.min(1024, size * 2)
                : Math.max(64, Math.floor(size / 2));
            await this.pause(signal, true);
          }
          await this.pause(signal, true);
        }
      } else {
        for (;;) {
          const started = performance.now();
          const rows = this.ftsBatch(options, cursor, size);
          const ids = rows.map((row) => row[0] as number);
          this.matching(options, ids, true, false).forEach((row) => matched.add(row.rowId));
          if (ids.length < size) break;
          size =
            performance.now() - started < 8
              ? Math.min(1024, size * 2)
              : Math.max(64, Math.floor(size / 2));
          cursor = ids[ids.length - 1];
          await this.pause(signal, true);
        }
      }
      // Reconcile edits, deletes, inserts and facet/reaction changes that happened
      // between chunks. The final empty read and result happen without a yield,
      // so the returned count is exact at completion on this connection.
      let seq = startSeq;
      for (;;) {
        const changes = this.query(
          'SELECT seq,event_rowid FROM search_changes WHERE seq>? ORDER BY seq LIMIT ?',
          [seq, BATCH]
        );
        if (changes.length === 0) return matched.size;
        const ids = [...new Set(changes.map((row) => row[1] as number))];
        ids.forEach((id) => matched.delete(id));
        this.matching(options, ids, false, false).forEach((row) => matched.add(row.rowId));
        seq = changes[changes.length - 1][0] as number;
        this.activeCounts.set(key, seq);
        await this.pause(signal, true);
      }
    } finally {
      this.activeCounts.delete(key);
      this.query('UPDATE search_tracking SET active=active-1');
      const minimum = Math.min(...this.activeCounts.values());
      if (Number.isFinite(minimum))
        this.query('DELETE FROM search_changes WHERE seq<=?', [minimum]);
      else this.query('DELETE FROM search_changes');
    }
  }

  async page(
    options: PageOptions,
    signal?: AbortSignal,
    filterCandidates?: (ids: number[]) => Promise<number[]>
  ): Promise<{ ids: number[]; hasMore: boolean }> {
    signal?.throwIfAborted();
    const limit = Math.max(1, Math.min(100, options.limit));
    if (options.roomIds.length === 0) return { ids: [], hasMore: false };
    const rank = options.orderBy === 'rank' && !!options.query.trim();
    if (rank && filterCandidates)
      throw new Error('Candidate verification requires chronological order');
    const verify = async (rows: Candidate[]) => {
      if (!filterCandidates || rows.length === 0) return rows;
      const accepted = new Set(await filterCandidates(rows.map((row) => row.rowId)));
      signal?.throwIfAborted();
      return rows.filter((row) => accepted.has(row.rowId));
    };
    if (rank) {
      // bm25 initializes phrase statistics per statement. Restarting it for each
      // rowid chunk is much slower than one compact ranking pass. Keep the exact
      // score/time/event-ID order, and hydrate only the selected page afterward.
      const filter = buildSearchFilter(options);
      const offset = Math.max(0, parseInt(options.pageToken ?? '0', 10) || 0);
      const rows = this.query(
        `SELECT e.rowid FROM events_fts CROSS JOIN events e ON e.rowid=events_fts.rowid
        WHERE ${filter.where} ORDER BY bm25(events_fts),e.origin_server_ts DESC,e.event_id DESC LIMIT ? OFFSET ?`,
        [...filter.bind, limit + 1, offset]
      );
      return {
        ids: rows.slice(0, limit).map((row) => row[0] as number),
        hasMore: rows.length > limit,
      };
    }
    const oldest = options.orderBy === 'oldest';
    const compare = (a: Candidate, b: Candidate) =>
      (a.ts - b.ts || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0)) *
      (oldest ? 1 : -1);
    let cursor: { ts: number; eventId: string } | undefined;
    if (options.pageToken) {
      try {
        const parsed = JSON.parse(options.pageToken);
        if (Number.isFinite(parsed.ts) && typeof parsed.eventId === 'string') cursor = parsed;
      } catch {
        /* Invalid cursors start at the head. */
      }
    }
    const required = limit + 1;
    const pageCursor = cursor;
    const withinPage = (row: Candidate) =>
      !pageCursor ||
      (oldest
        ? row.ts > pageCursor.ts || (row.ts === pageCursor.ts && row.eventId > pageCursor.eventId)
        : row.ts < pageCursor.ts || (row.ts === pageCursor.ts && row.eventId < pageCursor.eventId));
    let candidates: Candidate[] = [];
    const fts = options.query.trim() ? this.ftsBatch(options, 0, 1024) : undefined;
    const collectPostings = async () => {
      // Replace the chronological probe, using the ORIGINAL page boundary. A term
      // common in another room must not force a full scan of the selected history.
      candidates = [];
      let batch = fts ?? [];
      for (;;) {
        for (let chunk = 0; chunk < batch.length; chunk += BATCH) {
          const found = await verify(
            this.matching(
              options,
              batch.slice(chunk, chunk + BATCH).map((row) => row[0] as number),
              true
            )
          );
          candidates = candidates.concat(found.filter(withinPage)).sort(compare).slice(0, required);
          await this.pause(signal);
        }
        if (batch.length < 1024) break;
        batch = this.ftsBatch(options, batch[batch.length - 1][0] as number, 1024);
      }
    };
    if (fts && fts.length < 1024) {
      await collectPostings();
    } else {
      let probes = 0;
      const scopes = CooperativeSearch.scopes(options);
      while (candidates.length < required) {
        const window: Candidate[] = [];
        for (const scope of scopes) {
          window.push(...this.scopeBatch(options, scope, cursor, oldest, BATCH));
          await this.pause(signal);
        }
        const batch = window.sort(compare).slice(0, BATCH);
        if (batch.length === 0) break;
        const matches = new Set(
          this.matching(
            options,
            batch.map((row) => row.rowId)
          ).map((row) => row.rowId)
        );
        candidates.push(...(await verify(batch.filter((row) => matches.has(row.rowId)))));
        const last = batch[batch.length - 1];
        cursor = { ts: last.ts, eventId: last.eventId };
        if (batch.length < BATCH || candidates.length >= required) break;
        probes += 1;
        // Verified names can be sparse even when useful recent matches exist.
        // Give those matches a few more bounded windows before a posting traversal.
        const probeLimit = filterCandidates && candidates.length > 0 ? 16 : 4;
        if (fts && probes >= probeLimit) {
          await collectPostings();
          break;
        }
        await this.pause(signal);
      }
    }
    return {
      ids: candidates.slice(0, limit).map((row) => row.rowId),
      hasMore: candidates.length > limit,
    };
  }
}
