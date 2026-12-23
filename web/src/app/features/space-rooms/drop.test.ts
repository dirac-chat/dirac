import assert from 'node:assert/strict';
import test from 'node:test';
import { DropGroup, edgeScroll, groupDrop, roomDrop } from './drop';

const span = (id: string, top: number) => ({ id, top, bottom: top + 60 });
const groups: DropGroup[] = [
  { spaceId: 'top', top: 0, bottom: 240, rooms: [span('a', 60), span('b', 120), span('c', 180)] },
  { spaceId: 'empty', top: 260, bottom: 300, rooms: [] },
];

test('a room goes before the first one whose middle is below the pointer', () => {
  assert.deepEqual(roomDrop(groups, 70, 'c'), { spaceId: 'top', before: 'a', line: 60 });
  assert.deepEqual(roomDrop(groups, 100, 'c'), { spaceId: 'top', before: 'b', line: 120 });
  assert.deepEqual(roomDrop(groups, 235, 'a'), { spaceId: 'top', before: undefined, line: 240 });
  // Over itself it stays where it is.
  assert.deepEqual(roomDrop(groups, 145, 'b')?.before, 'c');
});

test('above, below and between the groups the nearest one takes it, also an empty one', () => {
  assert.equal(roomDrop(groups, -500, 'c')?.before, 'a');
  assert.deepEqual(roomDrop(groups, 280, 'a'), { spaceId: 'empty', before: undefined, line: 300 });
  assert.equal(roomDrop(groups, 256, 'a')?.spaceId, 'empty');
  assert.equal(roomDrop([], 10, 'a'), undefined);
});

test('a group goes to the nearest edge between groups', () => {
  const spans = [
    { id: 'x', top: 0, bottom: 200 },
    { id: 'y', top: 200, bottom: 300 },
    { id: 'z', top: 300, bottom: 340 },
  ];
  assert.deepEqual(groupDrop(spans, 20, 'z'), { before: 'x', line: 0 });
  assert.deepEqual(groupDrop(spans, 500, 'x'), { before: undefined, line: 340 });
  assert.deepEqual(groupDrop(spans, 210, 'y'), { before: 'z', line: 200 });
  assert.deepEqual(groupDrop(spans, 330, 'z'), { before: undefined, line: 340 });
  assert.equal(groupDrop([], 1, 'x'), undefined);
});

test('the page scrolls on at its edges, faster the nearer', () => {
  assert.equal(edgeScroll(300, 0, 600), 0);
  assert.ok(edgeScroll(50, 0, 600) < 0);
  assert.ok(edgeScroll(1, 0, 600) < edgeScroll(50, 0, 600));
  assert.equal(edgeScroll(900, 0, 600), 14);
});
