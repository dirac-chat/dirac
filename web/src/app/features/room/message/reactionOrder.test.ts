import assert from 'node:assert/strict';
import test from 'node:test';
import { ReactionGroup } from '../../../../backend/protocol.gen';
import { byCount } from './reactionOrder';

const group = (key: string, count: number): ReactionGroup => ({
  key,
  senders: Array.from({ length: count }, (_, index) => ({
    userId: `@user${index}:example.org`,
    ts: index,
    pending: false,
  })),
});

/** Shows each list in turn, as a message does while its reactions change. */
const shownInTurn = (lists: ReactionGroup[][]): string[][] => {
  let shown: string[] = [];
  return lists.map((reactions) => {
    shown = byCount(reactions, shown).map((g) => g.key);
    return shown;
  });
};

test('the most given reaction comes first', () => {
  const order = byCount([group('a', 1), group('b', 3), group('c', 2)]).map((g) => g.key);
  assert.deepEqual(order, ['b', 'c', 'a']);
});

test('equal counts first keep the order they came in', () => {
  const order = byCount([group('a', 2), group('b', 1), group('c', 2), group('d', 1)]).map(
    (g) => g.key
  );
  assert.deepEqual(order, ['a', 'c', 'b', 'd']);
});

test('a reaction that catches up stays behind the one that overtook it', () => {
  assert.deepEqual(
    shownInTurn([
      [group('a', 1)],
      [group('a', 1), group('b', 1)],
      [group('a', 1), group('b', 2)],
      [group('a', 2), group('b', 2)],
    ]),
    [['a'], ['a', 'b'], ['b', 'a'], ['b', 'a']]
  );
});

test('removing a reaction leaves the others where they were', () => {
  // The SDK moves its last group into the place of a removed one.
  assert.deepEqual(
    shownInTurn([
      [group('a', 1), group('b', 1), group('c', 1)],
      [group('c', 1), group('b', 1)],
    ]),
    [
      ['a', 'b', 'c'],
      ['b', 'c'],
    ]
  );
});

test('a new reaction comes after those of the same count shown before', () => {
  assert.deepEqual(
    shownInTurn([
      [group('b', 1), group('a', 1)],
      [group('c', 1), group('b', 1), group('a', 1)],
    ]),
    [
      ['b', 'a'],
      ['b', 'a', 'c'],
    ]
  );
});

test('a reaction nobody gives any more is left out', () => {
  assert.deepEqual(
    byCount([group('a', 0), group('b', 1)]).map((g) => g.key),
    ['b']
  );
});
