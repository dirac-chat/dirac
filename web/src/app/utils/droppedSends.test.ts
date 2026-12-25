import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { DroppedSend } from '../../backend/protocol.gen';
import { DroppedPlace, droppedText, markTold, untold, whereToTell } from './droppedSends';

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
  assert.match(
    droppedText({ what: 'deletion', gaveUp: true }, false),
    /: Dirac stopped retrying after seven days\.$/
  );
  assert.equal(
    droppedText({ what: 'pin' }, true),
    'This was not pinned: your homeserver refused it.'
  );
  assert.equal(
    droppedText({ what: 'unpin' }, false),
    'A message you unpinned is still pinned: your homeserver refused it.'
  );
  assert.equal(
    droppedText({ what: 'spaceOrder' }, false),
    'Your change to your spaces was not saved: your homeserver refused it.'
  );
});

test('a refused deletion is told where the row that comes back can show it', () => {
  const send: DroppedSend = {
    id: 20,
    what: 'deletion',
    roomId: '!room:example.org',
    eventId: '$a',
  };
  const here = { here: [send], elsewhere: [] };
  const elsewhere = { here: [], elsewhere: [send] };
  /** What is told, and with which of the rows on the screen, one after another. */
  const told = (rows: DroppedPlace[]) => {
    const at = rows.findIndex((row) => whereToTell([send], () => row, false));
    return [at, whereToTell([send], () => rows[at], false)];
  };
  // The session tells first: the row still reads as deleted.
  assert.deepEqual(told(['deleted', 'none']), [1, elsewhere]);
  assert.deepEqual(told(['deleted', 'ready']), [1, here]);
  // The timeline brings the row back first.
  assert.deepEqual(told(['none']), [0, elsewhere]);
  assert.deepEqual(told(['ready']), [0, here]);
  // It does not come back.
  assert.deepEqual(
    whereToTell([send], () => 'deleted', true),
    elsewhere
  );
  // What was not a deletion is told under a deleted message as well.
  const vote: DroppedSend = { ...send, what: 'vote' };
  assert.deepEqual(
    whereToTell([vote], () => 'deleted', false),
    { here: [vote], elsewhere: [] }
  );
});
