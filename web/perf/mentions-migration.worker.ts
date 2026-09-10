/* eslint-disable no-restricted-globals */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import sqlite3WasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url';
import { ALL_SCHEMA_SQL } from '../src/app/features/message-index/schema';
import { upgradeMentionSearchText } from '../src/app/features/message-index/mentionSearchText';

self.onmessage = async ({ data }) => {
  try {
    const sqlite = await sqlite3InitModule({
      locateFile: (path) => (path === 'sqlite3.wasm' ? sqlite3WasmUrl : path),
    });
    const pool = data.opfs
      ? await sqlite.installOpfsSAHPoolVfs({ name: 'mention-migration-bench', initialCapacity: 6 })
      : undefined;
    const db = pool ? new pool.OpfsSAHPoolDb('/synthetic.db') : new sqlite.oo1.DB(':memory:');
    const query = (sql: string, bind: (string | number | null)[] = []) =>
      db.exec({ sql, bind, returnValue: 'resultRows', rowMode: 'array' });
    try {
      ALL_SCHEMA_SQL.forEach((sql) => query(sql));
      query("INSERT INTO rooms(room_id,created_at,updated_at) VALUES ('room',0,0)");
      query('BEGIN');
      query(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
        INSERT INTO events(event_id,room_id,sender,origin_server_ts,type,content_kind,search_text,body,formatted_body,effective_content_json,mentions_user,created_at,updated_at)
        SELECT '$'||i,'room','other',i,'m.room.message','message',
          CASE WHEN i%10=0 THEN 'bobby' WHEN i%101=0 THEN 'y z' ELSE 'ordinary '||printf('%0200d',i) END,
          CASE WHEN i%10=0 THEN 'Bobby' WHEN i%101=0 THEN 'Bob'||char(10)||'> <x> y'||char(10)||char(10)||'z' ELSE 'ordinary '||printf('%0200d',i) END,
          CASE WHEN i%10=0 THEN '<img alt="Bob" src="mxc://a/b" />' ELSE NULL END,
          CASE WHEN i%10=0 THEN json_object('body','Bobby','format','org.matrix.custom.html','formatted_body','<img alt="Bob" src="mxc://a/b" />')
            WHEN i%101=0 THEN json_object('body','Bob'||char(10)||'> <x> y'||char(10)||char(10)||'z')
            ELSE json_object('body','ordinary '||printf('%0200d',i)) END,0,0,0 FROM n`,
        [data.size]
      );
      query('COMMIT');
      self.postMessage({ seeded: data.size });
      let start = performance.now();
      upgradeMentionSearchText(query, query, 'me');
      const expected =
        Math.floor(data.size / 10) + Math.floor(data.size / 101) - Math.floor(data.size / 1010);
      const count = () =>
        query("SELECT COUNT(*) FROM events_fts WHERE events_fts MATCH 'bob'")[0][0];
      if (count() !== expected || query('SELECT COUNT(*) FROM events')[0][0] !== data.size)
        throw new Error('Migration lost history or missed a candidate');
      self.postMessage({
        label: 'upgrade',
        ms: performance.now() - start,
        matches: count(),
      });
      start = performance.now();
      upgradeMentionSearchText(query, query, 'me');
      if (count() !== expected) throw new Error('Repeated migration changed results');
      self.postMessage({ label: 'idempotent-recheck', ms: performance.now() - start });
    } finally {
      db.close();
      await pool?.removeVfs();
    }
    self.postMessage({ done: true });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
