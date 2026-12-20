import test from 'node:test';
import assert from 'node:assert/strict';
import { keepListedTail } from './pagination';

type Row = { id: string; ts: number };
const row = (id: string, ts: number): Row => ({ id, ts });
const key = (r: Row) => r.id;
const ids = (rows: Row[]) => rows.map((r) => r.id);

test('a list fetched again that ends earlier keeps the rows past its end', () => {
  const before = [row('d', 40), row('c', 30), row('b', 20), row('a', 10)];
  // Two newer rows came at the top: the same number of rows ends at b.
  const fresh = [row('f', 60), row('e', 50), row('d', 40), row('c', 30)];
  assert.deepEqual(ids(keepListedTail(fresh, before, true, key)), ['f', 'e', 'd', 'c', 'b', 'a']);
});

test('a row the new answer leaves out within its span has left', () => {
  const before = [row('c', 30), row('b', 20), row('a', 10)];
  const fresh = [row('c', 30), row('a', 10)];
  assert.deepEqual(ids(keepListedTail(fresh, before, true, key)), ['c', 'a']);
});

test('a list that does not go on ends where it ends', () => {
  const before = [row('c', 30), row('b', 20), row('a', 10)];
  const fresh = [row('d', 40), row('c', 30)];
  assert.deepEqual(ids(keepListedTail(fresh, before, false, key)), ['d', 'c']);
});

test('the next page brings back a kept row once, in its place', () => {
  const kept = keepListedTail([row('c', 30)], [row('c', 30), row('b', 20), row('a', 10)], true, key);
  const paged = keepListedTail([row('c', 30), row('b', 20)], kept, true, key);
  assert.deepEqual(ids(paged), ['c', 'b', 'a']);
});
