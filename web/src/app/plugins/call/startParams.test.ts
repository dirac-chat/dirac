import assert from 'node:assert/strict';
import test from 'node:test';
import { reconnectParams, startParams, startRefusal } from './startParams';

const ring = {
  roomId: '!room:example.org',
  caller: '@caller:example.org',
  callerDevice: 'CALLERDEV',
  generation: 1,
  notification: '$notification',
};

test('each press of Answer names itself, and its retries and reconnects keep it', () => {
  const first = startParams(ring.roomId, true, true, undefined, ring);
  const second = startParams(ring.roomId, true, true, undefined, ring);
  assert.equal(typeof first.launch, 'string');
  assert.notEqual(first.launch, second.launch);
  assert.equal(reconnectParams(undefined)(first).launch, first.launch);
});

test('a call that answers no ring names no press of Answer', () => {
  assert.equal(startParams('!room:example.org', false, false).launch, undefined);
});

test('an answer refused because its call is over is told as such; a call elsewhere as before', () => {
  const ended = { code: 'bad_request', message: 'This call has ended' };
  assert.equal(startRefusal(ended, true), 'ended');
  // Only an answer is refused for that.
  assert.equal(startRefusal(ended, false), undefined);
  assert.equal(startRefusal({ code: 'conflict', message: 'in a call' }, false), 'elsewhere');
  assert.equal(startRefusal({ code: 'bad_request', message: 'the widget' }, true), undefined);
  assert.equal(startRefusal(new Error('gone'), true), undefined);
});
