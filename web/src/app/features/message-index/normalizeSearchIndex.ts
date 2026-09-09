import { normalizeIndexText } from './searchText';
import {
  CREATE_FTS_TABLE,
  CREATE_FTS_TRIGGER_INSERT,
  CREATE_FTS_TRIGGER_UPDATE,
  CREATE_FTS_TRIGGER_DELETE,
} from './schema';

type SqlValue = string | number | null;

/** Run inside the caller's migration transaction. Existing FTS triggers update changed rows. */
export const normalizeIndexedSearchText = (
  query: (sql: string, bind: SqlValue[]) => SqlValue[][],
  run: (sql: string, bind: SqlValue[]) => void
): void => {
  let cursor = 0;
  for (;;) {
    const rows = query(
      'SELECT rowid, search_text FROM events WHERE rowid > ? ORDER BY rowid LIMIT 1000;',
      [cursor]
    );
    if (!rows.length) break;
    rows.forEach(([rowid, text]) => {
      if (typeof text === 'string' && text !== normalizeIndexText(text)) {
        run('UPDATE events SET search_text = ? WHERE rowid = ?;', [
          normalizeIndexText(text),
          rowid,
        ]);
      }
    });
    cursor = rows[rows.length - 1][0] as number;
  }
};

/** Replace only derived FTS data, once, inside the caller's transaction. */
export const rebuildNormalizedSearchIndex = (
  query: (sql: string, bind: SqlValue[]) => SqlValue[][],
  run: (sql: string, bind?: SqlValue[]) => void
): void => {
  ['events_ai', 'events_au', 'events_ad'].forEach((name) => run(`DROP TRIGGER IF EXISTS ${name};`));
  run('DROP TABLE IF EXISTS events_fts;');
  normalizeIndexedSearchText(query, run);
  run(CREATE_FTS_TABLE);
  run("INSERT INTO events_fts(events_fts) VALUES ('rebuild');");
  [CREATE_FTS_TRIGGER_INSERT, CREATE_FTS_TRIGGER_UPDATE, CREATE_FTS_TRIGGER_DELETE].forEach((sql) =>
    run(sql)
  );
};
