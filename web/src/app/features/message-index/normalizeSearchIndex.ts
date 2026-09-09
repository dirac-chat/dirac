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
      if (typeof text === 'string' && text !== text.normalize('NFC')) {
        run('UPDATE events SET search_text = ? WHERE rowid = ?;', [text.normalize('NFC'), rowid]);
      }
    });
    cursor = rows[rows.length - 1][0] as number;
  }
};
