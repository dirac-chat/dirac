import test from 'node:test';
import assert from 'node:assert/strict';
import type { RoomFindings, FoundMessage } from '../../message-search/searchResults';
import { MergeSide, mergeNewest, mergeTurns, runsOf, searchDecided } from './mergeSearch';
import type { StoredRow } from './resultStore';

const item = (id: string, ts: number): FoundMessage =>
  ({
    rank: 0,
    event: { event_id: id, origin_server_ts: ts },
    context: {},
  } as unknown as FoundMessage);
const page = (roomId: string, ...rows: Array<[string, number]>): RoomFindings => ({
  roomId,
  messages: rows.map(([id, ts]) => item(id, ts)),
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

const stored = (roomId: string, id: string): StoredRow => ({
  key: id,
  roomId,
  item: item(id, 0),
  side: 0,
});

test('rows of one room in a row share a group', () => {
  const merged = mergeNewest([
    { groups: [page('!a', ['a3', 3], ['a2', 2])], hasMore: false },
    { groups: [page('!b', ['b1', 1])], hasMore: false },
  ]);
  const rows = merged.rows.map((row) => stored(row.roomId, row.item.event.event_id));
  assert.deepEqual(
    runsOf(rows, new Map()).map((run) => [run.roomId, run.rows.length]),
    [
      ['!a', 2],
      ['!b', 1],
    ]
  );
});

test('a run keeps its key as rows join it at either end', () => {
  const keys = new Map<string, string>();
  const first = runsOf([stored('!a', 'a2'), stored('!b', 'b1')], keys).map((run) => run.key);
  // A newer row of the same room above, an older one below: same runs.
  const second = runsOf(
    [stored('!a', 'a3'), stored('!a', 'a2'), stored('!b', 'b1'), stored('!b', 'b0')],
    keys
  ).map((run) => run.key);
  assert.deepEqual(second, first);
  // A newer row of another room above starts a run of its own.
  const third = runsOf(
    [stored('!c', 'c9'), stored('!a', 'a3'), stored('!a', 'a2'), stored('!b', 'b1')],
    keys
  ).map((run) => run.key);
  assert.deepEqual(third.slice(1), first);
  assert.equal(new Set(third).size, 3);
});

test('a run split in two keeps its key for its first part, and the keys stay unique', () => {
  const keys = new Map<string, string>();
  const [a] = runsOf([stored('!a', 'a3'), stored('!a', 'a1')], keys);
  const split = runsOf([stored('!a', 'a3'), stored('!b', 'b2'), stored('!a', 'a1')], keys);
  assert.equal(split[0].key, a.key);
  assert.equal(new Set(split.map((run) => run.key)).size, 3);
});

test('a side that read further than it kept holds back only what is older than where it read', () => {
  // The homeserver read down to 3 and kept nothing (a filter left it all out).
  const merged = mergeNewest([
    { groups: [page('!enc', ['e9', 9], ['e5', 5], ['e2', 2])], hasMore: false },
    { groups: [], hasMore: true, reached: 3 },
  ]);
  assert.deepEqual(
    merged.rows.map((row) => row.item.event.event_id),
    ['e9', 'e5']
  );
  assert.equal(merged.next, 1);
});

test('oldest first: the oldest of both sides lead', () => {
  assert.deepEqual(
    mergeNewest(
      [
        { groups: [page('!enc', ['e1', 1], ['e5', 5])], hasMore: false },
        { groups: [page('!pub', ['p3', 3])], hasMore: false },
      ],
      true
    ).rows.map((row) => row.item.event.event_id),
    ['e1', 'p3', 'e5']
  );
});

test('by relevance: the best of each side first, in turns, held where a side still loads', () => {
  const both = mergeTurns([
    { groups: [page('!enc', ['e-a', 1], ['e-b', 9])], hasMore: false },
    { groups: [page('!pub', ['p-a', 5]), page('!pub2', ['p-b', 2], ['p-c', 7])], hasMore: false },
  ]);
  assert.deepEqual(
    both.rows.map((row) => row.item.event.event_id),
    ['e-a', 'p-a', 'e-b', 'p-b', 'p-c']
  );
  const held = mergeTurns([
    { groups: [page('!enc', ['e-a', 1], ['e-b', 9], ['e-c', 3])], hasMore: false },
    { groups: [page('!pub', ['p-a', 5])], hasMore: true },
  ]);
  assert.deepEqual(
    held.rows.map((row) => row.item.event.event_id),
    ['e-a', 'p-a', 'e-b']
  );
  assert.equal(held.next, 1);
});

test('a search of encrypted rooms says nothing of its results while the index opens', () => {
  // The index still opening or busy: not decided, so no "No results".
  assert.equal(searchDecided(true, { unavailable: 'opening' }, 2, true), false);
  assert.equal(searchDecided(true, { unavailable: 'busy' }, 2, true), false);
  assert.equal(searchDecided(true, undefined, 2, true), false);
  // Ready, or for good unusable here: decided.
  assert.equal(searchDecided(true, { unavailable: undefined }, 2, true), true);
  assert.equal(searchDecided(true, { unavailable: 'noStorage' }, 2, false), true);
  // No encrypted room in the search: the index does not matter.
  assert.equal(searchDecided(true, { unavailable: 'opening' }, 0, true), true);
  // Before the login and the ignored users are known: never.
  assert.equal(searchDecided(false, { unavailable: undefined }, 0, true), false);
});
