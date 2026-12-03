import assert from 'node:assert/strict';
import test from 'node:test';
import { ReactionGroup } from '../../../../backend/protocol.gen';
import { shownReactions } from './reactionOrder';

const group = (key: string, count: number): ReactionGroup => ({
  key,
  senders: Array.from({ length: count }, (_, index) => ({
    userId: `@user${index}:example.org`,
    ts: index,
    pending: false,
  })),
});

test('reactions keep the order the backend gives, without the empty ones', () => {
  const shown = shownReactions([group('🎉', 1), group('👍', 2), group('🙂', 0)]);
  assert.deepEqual(
    shown.map((g) => g.key),
    ['🎉', '👍']
  );
});
