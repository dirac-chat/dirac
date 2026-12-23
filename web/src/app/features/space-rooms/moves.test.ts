import assert from 'node:assert/strict';
import test from 'node:test';
import { Move, OrderChange, orderedGroups } from './arrange';
import { createMoves } from './moves';
import type { SpaceGroup } from './spaceTree';

const TOP = '!top:example.org';
const link = (roomId: string, order?: string) => ({
  roomId,
  parentId: TOP,
  via: ['example.org'],
  order,
  suggested: false,
  ts: 1,
});
const start = (): SpaceGroup[] => [
  { spaceId: TOP, rooms: [link('!a', 'a'), link('!b', 'c'), link('!c', 'e')] },
];
const to = (roomId: string, before?: string): Move => ({
  roomId,
  from: TOP,
  to: TOP,
  before,
  group: false,
});
/** The page with its rooms in this order. */
const inOrder = (groups: SpaceGroup[], ...ids: string[]): SpaceGroup[] =>
  groups.map((group) => ({
    ...group,
    rooms: ids.flatMap((id) => group.rooms?.filter(({ roomId }) => roomId === id) ?? []),
  }));
const tick = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/** Moves whose writes are answered by hand. */
const world = () => {
  const writes: {
    move: Move;
    changes: OrderChange[];
    ok: () => void;
    fail: (why: string) => void;
  }[] = [];
  const timers: Array<() => void> = [];
  let changes = 0;
  const moves = createMoves({
    write: (move, orders) =>
      new Promise((resolve, reject) => {
        writes.push({ move, changes: orders, ok: resolve, fail: (why) => reject(new Error(why)) });
      }),
    may: () => true,
    changed: () => {
      changes += 1;
    },
    later: (run) => timers.push(run),
  });
  moves.see(start());
  const order = () =>
    moves
      .shown()[0]
      .rooms?.map(({ roomId }) => roomId)
      .join(' ');
  return { moves, writes, timers, order, changes: () => changes };
};

test('a move shows at once and stays until the rooms say it', async () => {
  const { moves, writes, order } = world();
  assert.ok(moves.add(to('!a', '!c')));
  assert.equal(order(), '!b !a !c');
  assert.equal(moves.view().saving, true);
  writes[0].ok();
  await tick();
  assert.equal(moves.view().saving, false);
  // The rooms have not come yet: nothing jumps back.
  moves.see(start());
  assert.equal(order(), '!b !a !c');
  moves.see(inOrder(orderedGroups(start(), writes[0].changes), '!b', '!a', '!c'));
  assert.equal(order(), '!b !a !c');
  // Someone else moves it back: that shows now.
  moves.see(start());
  assert.equal(order(), '!a !b !c');
});

test('moves are written one after the other', async () => {
  const { moves, writes, order } = world();
  moves.add(to('!a'));
  moves.add(to('!c', '!b'));
  assert.equal(order(), '!c !b !a');
  assert.equal(writes.length, 1);
  writes[0].ok();
  await tick();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].move.roomId, '!c');
});

test('steps that wait are written as one', async () => {
  const { moves, writes, order } = world();
  moves.add(to('!a', '!c'));
  moves.add(to('!c', '!b'));
  moves.add(to('!c'));
  assert.equal(order(), '!b !a !c');
  writes[0].ok();
  await tick();
  // Up and down again: it stands where it was, so there is nothing to write.
  assert.equal(writes.length, 1);
  assert.equal(moves.view().saving, false);
});

test('a move that fails is taken back, with those made after it, and says why', async () => {
  const { moves, writes, order } = world();
  moves.add(to('!a'));
  moves.add(to('!c', '!b'));
  const saved = moves.whenSaved();
  writes[0].fail('The homeserver said no.');
  assert.equal(await saved, false);
  assert.equal(order(), '!a !b !c');
  assert.equal(moves.view().problem, 'The homeserver said no.');
  assert.equal(moves.view().saving, false);
  // Leaving is possible then, and the next move clears the words.
  assert.equal(await moves.whenSaved(), true);
  moves.add(to('!a'));
  assert.equal(moves.view().problem, undefined);
});

test('two finished moves of one room do not undo each other', async () => {
  const { moves, writes, order } = world();
  moves.add(to('!a'));
  writes[0].ok();
  await tick();
  moves.add(to('!a', '!c'));
  writes[1].ok();
  await tick();
  moves.see(inOrder(orderedGroups(start(), writes[1].changes), '!b', '!a', '!c'));
  assert.equal(order(), '!b !a !c');
});

test('a move the rooms never say is given up after a while', async () => {
  const { moves, writes, timers, order } = world();
  moves.add(to('!a'));
  writes[0].ok();
  await tick();
  assert.equal(order(), '!b !c !a');
  timers.forEach((run) => run());
  assert.equal(order(), '!a !b !c');
});

test('a move to where it stands is none', () => {
  const { moves, writes, changes } = world();
  assert.equal(moves.add(to('!a', '!b')), false);
  assert.equal(moves.add(to('!gone', '!b')), false);
  assert.equal(writes.length, 0);
  assert.equal(changes(), 0);
});

test('leaving waits for the last write', async () => {
  const { moves, writes } = world();
  assert.equal(await moves.whenSaved(), true);
  moves.add(to('!a'));
  let left = false;
  moves.whenSaved().then(() => {
    left = true;
  });
  await tick();
  assert.equal(left, false);
  writes[0].ok();
  await tick();
  assert.equal(left, true);
});
