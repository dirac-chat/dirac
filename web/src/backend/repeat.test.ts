import test from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS } from './protocol.gen';
import { REPEAT, repeatOf } from './repeat';

test('every command of the protocol says whether it may be asked again, and no other name', () => {
  const known = Object.keys(COMMANDS).sort();
  const classified = Object.keys(REPEAT).sort();
  assert.deepEqual(
    known.filter((name) => !classified.includes(name)),
    [],
    'commands nobody classified'
  );
  assert.deepEqual(
    classified.filter((name) => !known.includes(name)),
    [],
    'classified names the protocol does not have'
  );
});

test('a send is asked again only under the transaction ID the caller chose', () => {
  assert.equal(repeatOf('timeline.send', { txnId: 'tab-1' }), 'repeat');
  assert.equal(repeatOf('timeline.send', {}), 'once');
  assert.equal(repeatOf('timeline.sendAttachment', { txnId: 'tab-2' }), 'repeat');
  assert.equal(repeatOf('timeline.sendAttachment', {}), 'once');
});

test('a read is asked again only up to an event that was seen', () => {
  assert.equal(repeatOf('timeline.markRead', { upTo: '$seen' }), 'repeat');
  assert.equal(repeatOf('timeline.markRead', {}), 'once');
  assert.equal(repeatOf('room.markRead', { roomId: '!a' }), 'once');
  assert.equal(repeatOf('rooms.markRead', { roomIds: ['!a'] }), 'once');
});

test('a raw request is asked again only when it reads', () => {
  assert.equal(repeatOf('raw.request', { method: 'GET', path: '/x' }), 'read');
  assert.equal(repeatOf('raw.request', { method: 'get', path: '/x' }), 'read');
  assert.equal(repeatOf('raw.request', { method: 'PUT', path: '/x' }), 'once');
});

test('a toggle, and a name the protocol does not have, are never asked again', () => {
  assert.equal(repeatOf('timeline.react', {}), 'once');
  assert.equal(repeatOf('no.such', {}), 'once');
  assert.equal(repeatOf('search.messages', {}), 'read');
});
