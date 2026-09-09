/* eslint-disable no-restricted-globals */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import sqlite3WasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url';
import { benchmark } from './fts-benchmark';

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
      benchmark(
        (sql, bind = []) => db.exec({ sql, bind, returnValue: 'resultRows', rowMode: 'array' }),
        (value) => self.postMessage(value),
        data.size
      );
    } finally {
      db.close();
      await pool?.removeVfs();
    }
    self.postMessage({ done: true });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
