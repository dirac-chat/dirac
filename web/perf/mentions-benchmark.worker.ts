/* eslint-disable no-restricted-globals, no-await-in-loop, no-restricted-syntax */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import sqlite3WasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url';
import { benchmark } from './fts-benchmark';
import {
  CooperativeSearch,
  installSearchTracking,
} from '../src/app/features/message-index/cooperativeSearch';
import { indexedMentionPage } from '../src/app/features/message-index/indexedMentionPage';
import { readMentionBatch } from '../src/app/features/message-index/localMentionScan';
import { matchesRecentMention } from '../src/app/notifications/mentions';

self.onmessage = async ({ data }) => {
  try {
    const sqlite = await sqlite3InitModule({
      locateFile: (path) => (path === 'sqlite3.wasm' ? sqlite3WasmUrl : path),
    });
    const pool = data.opfs
      ? await sqlite.installOpfsSAHPoolVfs({ name: 'mention-page-benchmark', initialCapacity: 6 })
      : undefined;
    const db = pool ? new pool.OpfsSAHPoolDb('/synthetic.db') : new sqlite.oo1.DB(':memory:');
    try {
      let longestSql = 0;
      const query = (sql: string, bind: (string | number)[] = []) => {
        const start = performance.now();
        const rows = db.exec({ sql, bind, returnValue: 'resultRows', rowMode: 'array' });
        longestSql = Math.max(longestSql, performance.now() - start);
        return rows;
      };
      benchmark(query, (value) => self.postMessage(value), data.size, true);
      // Give the pre-existing synthetic candidates real matching content.
      query(`UPDATE events SET effective_content_json=json_object('body',search_text||' '||body,
        'm.mentions',json_object('user_ids',json(CASE WHEN mentions_user=1 THEN '["me"]' ELSE '[]' END)))`);
      installSearchTracking(query);
      const engine = new CooperativeSearch(query);
      for (const name of ['common', 'rare', 'bob', 'absent']) {
        longestSql = 0;
        const start = performance.now();
        const first = await indexedMentionPage(query, engine, '!room', 'me', [name]);
        const ms = performance.now() - start;
        const nextStart = performance.now();
        const second = await indexedMentionPage(
          query,
          engine,
          '!room',
          'me',
          [name],
          20,
          first.cursor
        );
        if (new Set([...first.mentions, ...second.mentions].map((row) => row.eventId)).size !== 40)
          throw Error('Duplicate or missing page');
        self.postMessage({
          label: `mentions/${name}`,
          ms,
          nextMs: performance.now() - nextStart,
          longestSql,
          rows: first.mentions.length,
        });
      }
      // No explicit hits for this user: prove absence does not require a raw scan.
      let start = performance.now();
      const absent = await indexedMentionPage(query, engine, '!room', 'nobody', ['absent']);
      if (absent.mentions.length || absent.hasMore) throw Error('Not absent');
      self.postMessage({ label: 'mentions/entirely-absent', ms: performance.now() - start });
      query(
        `UPDATE events SET search_text='Hộ ᲒᲘᲝᲠგი',effective_content_json='{"body":"Hộ ᲒᲘᲝᲠგი"}' WHERE rowid%1000=0`
      );
      start = performance.now();
      const unicode = await indexedMentionPage(query, engine, '!room', 'nobody', ['Hộ']);
      if (unicode.mentions.length !== 20) throw Error('Unicode missing');
      self.postMessage({ label: 'mentions/unicode', ms: performance.now() - start });
      start = performance.now();
      const batch = readMentionBatch(query, 'session', '!room', 100);
      const symbolMatches = batch.rows.filter((row) =>
        matchesRecentMention(JSON.parse(row.content), 'nobody', ['🦊'])
      );
      self.postMessage({
        label: 'mentions/symbol-fallback-100',
        ms: performance.now() - start,
        rows: batch.rows.length,
        matches: symbolMatches.length,
      });
    } finally {
      db.close();
      await pool?.removeVfs();
    }
    self.postMessage({ done: true });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
