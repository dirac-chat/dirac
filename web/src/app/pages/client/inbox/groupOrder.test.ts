import test from 'node:test';
import assert from 'node:assert/strict';
import { ListedNotification } from '../../../../backend/protocol.gen';
import { groupByRoom } from './groupOrder';

/** Rows such as `a5`: a message of room `a` at the time 5, newest first. */
const rows = (...names: string[]): ListedNotification[] =>
  names
    .map((name) => ({
      roomId: name[0],
      read: false,
      ts: Number(name.slice(1)),
      highlight: false,
      event: { event_id: name },
    }))
    .sort((a, b) => b.ts - a.ts);
const shown = (groups: ReturnType<typeof groupByRoom>) =>
  groups.map(({ roomId, rows: own }) => `${roomId}: ${own.map(({ ts }) => ts).join(' ')}`);

test('every room stands once, the one with the newest message first', () => {
  assert.deepEqual(shown(groupByRoom(rows('a9', 'b8', 'a7', 'c6', 'b5', 'a1'))), [
    'a: 9 7 1',
    'b: 8 5',
    'c: 6',
  ]);
  assert.deepEqual(groupByRoom([]), []);
});

test('while someone reads, a room keeps its place whatever comes to it', () => {
  const order = ['a', 'b', 'c'];
  assert.deepEqual(shown(groupByRoom(rows('c20', 'a9', 'b8', 'c6'), order)), [
    'a: 9',
    'b: 8',
    'c: 20 6',
  ]);
  // Once everything of a room was read it is gone, and the others stay.
  assert.deepEqual(shown(groupByRoom(rows('c20', 'b8'), order)), ['b: 8', 'c: 20']);
});

test('a room that was not there comes in by the time of its newest message', () => {
  const order = ['a', 'b', 'c'];
  const before = ['a9', 'b8', 'c6'];
  // A new message brings it to the top, several of them the newest first.
  assert.deepEqual(shown(groupByRoom(rows(...before, 'd10', 'e11', 'e2'), order)), [
    'e: 11 2',
    'd: 10',
    'a: 9',
    'b: 8',
    'c: 6',
  ]);
  // A further page of the list brings it below.
  assert.deepEqual(shown(groupByRoom(rows(...before, 'd3', 'e7'), order)), [
    'a: 9',
    'b: 8',
    'e: 7',
    'c: 6',
    'd: 3',
  ]);
});
