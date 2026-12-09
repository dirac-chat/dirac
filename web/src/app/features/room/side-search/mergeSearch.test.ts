import test from 'node:test';
import assert from 'node:assert/strict';
import type { ResultGroup, ResultItem } from '../../message-search/useMessageSearch';
import { MergeSide, mergeNewest, runsByRoom } from './mergeSearch';

const item = (id: string, ts: number): ResultItem =>
  ({
    rank: 0,
    event: { event_id: id, origin_server_ts: ts },
    context: {},
  } as unknown as ResultItem);
const page = (roomId: string, ...rows: Array<[string, number]>): ResultGroup => ({
  roomId,
  items: rows.map(([id, ts]) => item(id, ts)),
});
const ids = (sides: MergeSide[]) => mergeNewest(sides).rows.map((row) => row.item.event.event_id);

test('two finished sides show as one list, newest first', () => {
  assert.deepEqual(
    ids([
      { groups: [page('!enc', ['e9', 9], ['e5', 5])], hasMore: false },
      { groups: [page('!pub', ['p7', 7], ['p1', 1])], hasMore: false },
    ]),
    ['e9', 'p7', 'e5', 'p1']
  );
});

test('a side with more to load holds back what is older than its last row', () => {
  const merged = mergeNewest([
    { groups: [page('!enc', ['e9', 9], ['e6', 6])], hasMore: true },
    { groups: [page('!pub', ['p8', 8], ['p2', 2])], hasMore: false },
  ]);
  // p2 could be preceded by an encrypted row between 6 and 2 not loaded yet.
  assert.deepEqual(
    merged.rows.map((row) => row.item.event.event_id),
    ['e9', 'p8', 'e6']
  );
  assert.equal(merged.next, 0);
  assert.equal(merged.more, true);
});

test('rows shown never move as pages load', () => {
  const first = ids([
    { groups: [page('!enc', ['e9', 9], ['e6', 6])], hasMore: true },
    { groups: [page('!pub', ['p8', 8], ['p4', 4])], hasMore: true },
  ]);
  const second = ids([
    {
      groups: [page('!enc', ['e9', 9], ['e6', 6]), page('!enc', ['e5', 5], ['e3', 3])],
      hasMore: false,
    },
    { groups: [page('!pub', ['p8', 8], ['p4', 4])], hasMore: true },
  ]);
  assert.deepEqual(second.slice(0, first.length), first);
  assert.deepEqual(second, ['e9', 'p8', 'e6', 'e5', 'p4']);
});

test('the side that holds the list back is the one to load next', () => {
  const merged = mergeNewest([
    { groups: [page('!enc', ['e9', 9], ['e2', 2])], hasMore: true },
    { groups: [page('!pub', ['p8', 8], ['p6', 6])], hasMore: true },
  ]);
  assert.equal(merged.next, 1);
  assert.deepEqual(
    merged.rows.map((row) => row.item.event.event_id),
    ['e9', 'p8', 'p6']
  );
});

test('a side still loading its first page holds everything back', () => {
  const merged = mergeNewest([
    { groups: [page('!enc', ['e9', 9])], hasMore: false },
    { groups: [], hasMore: true },
  ]);
  assert.deepEqual(merged.rows, []);
  assert.equal(merged.next, 1);
});

test('a row on both sides shows once', () => {
  assert.deepEqual(
    ids([
      { groups: [page('!r', ['x', 5])], hasMore: false },
      { groups: [page('!r', ['x', 5])], hasMore: false },
    ]),
    ['x']
  );
});

test('rows of one room in a row share a group', () => {
  const merged = mergeNewest([
    { groups: [page('!a', ['a3', 3], ['a2', 2])], hasMore: false },
    { groups: [page('!b', ['b1', 1])], hasMore: false },
  ]);
  assert.deepEqual(
    runsByRoom(merged.rows).map((group) => [group.roomId, group.items.length]),
    [
      ['!a', 2],
      ['!b', 1],
    ]
  );
});
