/* eslint-disable no-console */
import { DatabaseSync } from 'node:sqlite';
import { benchmark } from './fts-benchmark';

const db = new DatabaseSync(':memory:');
try {
  benchmark(
    (sql, bind = []) =>
      db
        .prepare(sql)
        .all(...bind)
        .map(Object.values),
    (value) => console.log(JSON.stringify(value)),
    Number(process.env.FTS_BENCH_SIZE ?? 300000)
  );
} finally {
  db.close();
}
