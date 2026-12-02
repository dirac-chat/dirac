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

test('the most given reaction comes first', () => {
  const order = byCount([group('a', 1), group('b', 3), group('c', 2)]).map((g) => g.key);
  assert.deepEqual(order, ['b', 'c', 'a']);
});

test('equal counts keep the order they came in', () => {
  const order = byCount([group('a', 2), group('b', 1), group('c', 2), group('d', 1)]).map(
    (g) => g.key
  );
  assert.deepEqual(order, ['a', 'c', 'b', 'd']);
});

test('a reaction nobody gives any more is left out', () => {
  assert.deepEqual(
    byCount([group('a', 0), group('b', 1)]).map((g) => g.key),
    ['b']
  );
});
