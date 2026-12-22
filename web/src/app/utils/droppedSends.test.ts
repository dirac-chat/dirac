import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { DroppedSend } from '../../backend/protocol.gen';
import { untold } from './droppedSends';

test('each dropped send is told once, also those that came together or in the background', () => {
  const dropped: DroppedSend[] = [
    { id: 10, what: 'reaction' },
    { id: 11, what: 'deletion' },
    { id: 12, what: 'reaction' },
  ];
  assert.deepEqual(untold('one', []), []);
  assert.deepEqual(untold('one', dropped), ['reaction', 'deletion']);
  assert.deepEqual(untold('one', dropped), []);
  assert.deepEqual(untold('one', [...dropped, { id: 13, what: 'vote' }]), ['vote']);
  // Another sign-in has its own.
  assert.deepEqual(untold('two', dropped.slice(1)), ['deletion', 'reaction']);
});
