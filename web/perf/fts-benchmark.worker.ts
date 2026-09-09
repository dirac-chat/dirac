/* eslint-disable no-restricted-globals */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import sqlite3WasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url';
import { benchmark } from './fts-benchmark';
import {
  CooperativeSearch,
  installSearchTracking,
} from '../src/app/features/message-index/cooperativeSearch';

self.onmessage = async ({ data }) => {
  try {
    const sqlite3 = await sqlite3InitModule({
      locateFile: (path: string) => (path === 'sqlite3.wasm' ? sqlite3WasmUrl : path),
    });
    const pool = data.opfs
      ? await sqlite3.installOpfsSAHPoolVfs({
          name: 'dirac-fts-benchmark',
          initialCapacity: 6,
        })
      : undefined;
    const db = pool ? new pool.OpfsSAHPoolDb('/synthetic.db') : new sqlite3.oo1.DB(':memory:');
    try {
      let longestSql = 0;
      const query = (sql: string, bind: (string | number)[] = []) => {
        const started = performance.now();
        const result = db.exec({ sql, bind, returnValue: 'resultRows', rowMode: 'array' });
        longestSql = Math.max(longestSql, performance.now() - started);
        return result;
      };
      benchmark(query, (value) => self.postMessage(value), data.size, data.currentOnly);
      installSearchTracking(query);
      const engine = new CooperativeSearch(query);
      for (const term of ['rare', 'common', 'absent']) {
        longestSql = 0;
        let start = performance.now();
        const page = await engine.page({ roomIds: ['!room'], query: term, limit: 20 });
        self.postMessage({
          label: `implemented/page/${term}`,
          ms: performance.now() - start,
          longestSql,
          rows: page.ids.length,
          hasMore: page.hasMore,
        });
        let finished = false;
        longestSql = 0;
        start = performance.now();
        const counting = engine.count({ roomIds: ['!room'], query: term }).then((count) => {
          finished = true;
          return count;
        });
        const next = await engine.page({ roomIds: ['!room'], query: 'rare', limit: 20 });
        self.postMessage({
          label: `implemented/page-during-count/${term}`,
          ms: performance.now() - start,
          countFinished: finished,
          rows: next.ids.length,
        });
        const count = await counting;
        const expected =
          term === 'common'
            ? Math.floor(data.size / 2)
            : term === 'rare'
            ? Math.floor(data.size / 1000)
            : 0;
        if (count !== expected) throw new Error(`Count ${count} != ${expected}`);
        self.postMessage({
          label: `implemented/count/${term}`,
          ms: performance.now() - start,
          longestSql,
          count,
        });
      }
    } finally {
      db.close();
      await pool?.removeVfs();
    }
    self.postMessage({ done: true });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
