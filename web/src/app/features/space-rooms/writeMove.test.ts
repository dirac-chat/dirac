import assert from 'node:assert/strict';
import test from 'node:test';
import { moveIO, writeMove } from './writeMove';
import type { MoveIO, moveRoom } from './moveRoom';

const TOP = '!top:example.org';
const SUB = '!sub:example.org';
const ME = '@me:example.org';

const calls = () => {
  const asked: Parameters<typeof moveRoom>[1][] = [];
  const run: typeof moveRoom = async (_io, move) => {
    asked.push(move);
  };
  return { asked, run };
};
const io = {} as MoveIO;

test('a room that goes into another space is moved in one go', async () => {
  const { asked, run } = calls();
  await writeMove(
    io,
    { roomId: '!a', from: TOP, to: SUB, before: undefined, group: false },
    [{ parentId: SUB, roomId: '!a', order: 'x' }],
    { joined: true, joinRule: 'restricted' },
    run
  );
  assert.equal(asked.length, 1);
  assert.deepEqual([asked[0].from, asked[0].to, asked[0].joinRule], [TOP, SUB, 'restricted']);
});

test('new orders are written space by space, through the same way', async () => {
  const { asked, run } = calls();
  await writeMove(
    io,
    { roomId: '!g', from: TOP, to: TOP, before: undefined, group: true },
    [
      { parentId: SUB, roomId: '!h', order: 'a' },
      { parentId: TOP, roomId: '!k', order: 'b' },
      { parentId: TOP, roomId: '!g', order: 'c' },
    ],
    { joined: true, joinRule: 'public' },
    run
  );
  assert.deepEqual(
    asked.map(({ roomId, from, to, orders }) => [roomId, from, to, orders.length]),
    [
      ['!g', TOP, TOP, 2],
      ['!h', SUB, SUB, 1],
    ]
  );
});

test('a write that fails stops those after it', async () => {
  const tried: string[] = [];
  await assert.rejects(
    writeMove(
      io,
      { roomId: '!g', from: TOP, to: TOP, before: undefined, group: true },
      [
        { parentId: TOP, roomId: '!g', order: 'c' },
        { parentId: SUB, roomId: '!h', order: 'a' },
      ],
      { joined: true, joinRule: 'public' },
      async (_io, { roomId }) => {
        tried.push(roomId);
        throw new Error('no');
      }
    )
  );
  assert.deepEqual(tried, ['!g']);
});

const levels = { users: { [ME]: 50 }, state_default: 50, events: { 'm.room.join_rules': 100 } };
const reads = (stored: Record<string, unknown> | undefined, founders: Set<string> | undefined) =>
  moveIO({
    read: async () => stored,
    write: async () => undefined,
    founders: async () => founders,
    name: (id) => id,
    userId: ME,
  });

test('what the account may change is told from the levels as they are now', async () => {
  const known = reads(levels, new Set());
  assert.equal(await known.mayChange(TOP, 'm.space.child'), true);
  assert.equal(await known.mayChange(TOP, 'm.room.join_rules'), false);
  assert.equal(await reads(levels, new Set([ME])).mayChange(TOP, 'm.room.join_rules'), true);
  assert.equal(await reads(undefined, new Set([ME])).mayChange(TOP, 'm.space.child'), true);
});

test('what cannot be told is not taken for a no', async () => {
  assert.equal(await reads(levels, undefined).mayChange(TOP, 'm.space.child'), true);
  assert.equal(await reads(levels, undefined).mayChange(TOP, 'm.room.join_rules'), undefined);
  assert.equal(await reads(undefined, new Set()).mayChange(TOP, 'm.space.child'), undefined);
});
