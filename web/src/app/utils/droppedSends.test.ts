import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { DroppedSend } from '../../backend/protocol.gen';
import { droppedText, markTold, untold } from './droppedSends';

test('each dropped send is told once, also those that came together or in the background', () => {
  const roomId = '!room:example.org';
  const dropped: DroppedSend[] = [
    { id: 10, what: 'reaction', roomId },
    { id: 11, what: 'deletion', roomId },
    { id: 12, what: 'reaction', roomId },
  ];
  const vote: DroppedSend = { id: 13, what: 'vote', roomId };
  assert.deepEqual(untold('one', []), []);
  assert.deepEqual(untold('one', dropped), dropped);
  // Not told by being looked at.
  assert.deepEqual(untold('one', dropped), dropped);
  markTold('one', dropped);
  assert.deepEqual(untold('one', dropped), []);
  assert.deepEqual(untold('one', [...dropped, vote]), [vote]);
  // Another sign-in has its own.
  assert.deepEqual(untold('two', dropped.slice(1)), dropped.slice(1));
});

test('it says what was not done and whether it was refused or given up', () => {
  assert.equal(
    droppedText({ what: 'reaction' }, true),
    'Your reaction was not sent: your homeserver refused it.'
  );
  assert.match(droppedText({ what: 'deletion', gaveUp: true }, false), /seven days.*gave up\.$/);
});
