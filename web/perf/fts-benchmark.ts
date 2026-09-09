/* eslint-disable no-restricted-syntax */
// Synthetic query-plan investigation; never opens an application database.
import { ALL_SCHEMA_SQL } from '../src/app/features/message-index/schema';
import { mentionCandidateFilter } from '../src/app/features/message-index/nameMentionsQuery';

type Query = (sql: string, bind?: (string | number)[]) => unknown[][];

export function benchmark(
  query: Query,
  log: (value: unknown) => void,
  size = 300000,
  seedOnly = false
) {
  ALL_SCHEMA_SQL.forEach((sql) => query(sql));
  log({ sqlite: query('SELECT sqlite_version()'), size });
  const seedStart = performance.now();
  query('BEGIN');
  query("INSERT INTO rooms(room_id,created_at,updated_at) VALUES ('!room',0,0), ('!other',0,0)");
  // Six months, ten senders; one additional room exercises room filtering.
  // Messages have ~200 bytes of body plus duplicated effective JSON, as in the index.
  query(
    `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO events(event_id,room_id,sender,origin_server_ts,type,content_kind,
      search_text,body,effective_content_json,mentions_user,created_at,updated_at)
    SELECT '$'||i, CASE WHEN i <= ? THEN '!room' ELSE '!other' END,
      '@user'||(i%10), 1700000000000 + i*51840, 'm.room.message','message',
      CASE WHEN i%1000=0 THEN 'rare common bob' WHEN i%100=0 THEN 'common bob'
        WHEN i%2=0 THEN 'common ordinary' ELSE 'ordinary' END,
      printf('%0200d',i), json_object('body',printf('%0200d',i)), i%500=0, 0,0 FROM n`,
    [size + Math.floor(size / 10), size]
  );
  query('COMMIT');
  log({ seedMs: performance.now() - seedStart });
  if (seedOnly) return;

  const measure = (label: string, sql: string, bind: (string | number)[] = []) => {
    const plan = query(`EXPLAIN QUERY PLAN ${sql}`, bind);
    log({ starting: label, plan });
    const start = performance.now();
    const rows = query(sql, bind);
    log({ label, ms: performance.now() - start, rows: rows.length, first: rows[0]?.slice(0, 2) });
    return rows;
  };
  const current = 'events e JOIN events_fts ON events_fts.rowid=e.rowid';
  const ftsFirst = 'events_fts CROSS JOIN events e ON e.rowid=events_fts.rowid';
  const where = 'e.room_id=? AND events_fts MATCH ?';
  const same = (a: unknown[][], b: unknown[][]) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('Query results differ');
  };
  for (const term of ['rare', 'common', 'absent']) {
    const bind = ['!room', term];
    same(
      measure(`count/current/${term}`, `SELECT COUNT(*) FROM ${current} WHERE ${where}`, bind),
      measure(`count/fts-first/${term}`, `SELECT COUNT(*) FROM ${ftsFirst} WHERE ${where}`, bind)
    );
    same(
      measure(
        `page/current/${term}`,
        `SELECT e.* FROM ${current} WHERE ${where}
        ORDER BY e.origin_server_ts DESC,e.event_id DESC LIMIT 20`,
        bind
      ),
      measure(
        `page/fts-first/${term}`,
        `SELECT e.* FROM ${ftsFirst} WHERE ${where}
        ORDER BY e.origin_server_ts DESC,e.event_id DESC LIMIT 20`,
        bind
      )
    );
  }
  const names = mentionCandidateFilter('!room', ['bob']);
  const namesFirst = names.where.replace(
    'events e JOIN events_fts ON events_fts.rowid = e.rowid',
    ftsFirst
  );
  for (const [label, projection, suffix] of [
    ['count', 'COUNT(*)', ''],
    ['page', '*', 'ORDER BY origin_server_ts DESC,event_id DESC LIMIT 20'],
  ]) {
    same(
      measure(
        `names/${label}/current`,
        `SELECT ${projection} FROM events WHERE ${names.where} ${suffix}`,
        names.bind
      ),
      measure(
        `names/${label}/fts-first`,
        `SELECT ${projection} FROM events WHERE ${namesFirst} ${suffix}`,
        names.bind
      )
    );
  }
  measure(
    'local-scan/1000',
    `SELECT event_id,body,effective_content_json FROM events
    WHERE room_id=? ORDER BY origin_server_ts DESC LIMIT 1000`,
    ['!room']
  );
  measure(
    'count/current/rare/one-day',
    `SELECT COUNT(*) FROM ${current} WHERE ${where}
    AND e.origin_server_ts >= ?`,
    ['!room', 'rare', 1700000000000 + size * 51840 - 86400000]
  );
  measure('analyze', 'ANALYZE');
  measure('count/analyzed/rare', `SELECT COUNT(*) FROM ${current} WHERE ${where}`, [
    '!room',
    'rare',
  ]);
  measure(
    'page/analyzed/rare',
    `SELECT e.* FROM ${current} WHERE ${where}
    ORDER BY e.origin_server_ts DESC,e.event_id DESC LIMIT 20`,
    ['!room', 'rare']
  );
}
