import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getMatrixToRoom,
  getMatrixToRoomEvent,
  getMatrixToUser,
  parseMatrixToRoom,
  parseMatrixToRoomEvent,
  parseMatrixToUser,
  testMatrixTo,
} from './matrix-to';

const link = (to: string) => `https://matrix.to/#/${to}`;

test('a link leads to the person, the room or the message it was made for', () => {
  assert.equal(parseMatrixToUser(getMatrixToUser('@ann:example.org')), '@ann:example.org');
  assert.deepEqual(parseMatrixToRoom(getMatrixToRoom('#harbor:example.org')), {
    roomIdOrAlias: '#harbor:example.org',
    viaServers: undefined,
  });
  assert.deepEqual(
    parseMatrixToRoom(getMatrixToRoom('!harbor', ['example.org', 'example.net:8448'])),
    { roomIdOrAlias: '!harbor', viaServers: ['example.org', 'example.net:8448'] }
  );
  assert.deepEqual(
    parseMatrixToRoomEvent(
      getMatrixToRoomEvent('!harbor:example.org', '$a_b+c', ['example.org'], '$root')
    ),
    {
      roomIdOrAlias: '!harbor:example.org',
      viaServers: ['example.org'],
      eventId: '$a_b+c',
      threadRootId: '$root',
    }
  );
});

test('a link is written as others write it, its servers with percent signs', () => {
  assert.equal(getMatrixToUser('@ann:example.org'), link('@ann:example.org'));
  assert.equal(
    getMatrixToRoomEvent(
      '!harbor:example.org',
      '$message',
      ['a.example', 'b.example:8448'],
      '$root'
    ),
    link('!harbor:example.org/$message?via=a.example&via=b.example%3A8448&thread=%24root')
  );
});

test('a slash at the end belongs to no ID, and a room needs no server', () => {
  assert.equal(parseMatrixToUser(link('@ann:example.org/')), '@ann:example.org');
  assert.equal(parseMatrixToRoom(link('#harbor/'))?.roomIdOrAlias, '#harbor');
  assert.equal(parseMatrixToRoomEvent(link('!harbor/$message/?via=a'))?.eventId, '$message');
  // One within the ID of a message ends it: the link is one of the web then.
  assert.equal(parseMatrixToRoomEvent(link('!harbor:example.org/$a/b')), undefined);
});

test('a link to a person says nothing but whom', () => {
  assert.equal(parseMatrixToUser(link('@ann:example.org?via=example.org')), undefined);
  assert.equal(parseMatrixToUser(link('@ann:example.org/$message')), undefined);
});

test('what names no one and nothing is none of these', () => {
  [
    '',
    'nothing',
    '@ann',
    '!',
    '#',
    '!har bor',
    '$message',
    '%',
    '%40ann',
    '?via=a.example',
  ].forEach((to) => {
    assert.equal(parseMatrixToUser(link(to)), undefined, to);
    assert.equal(parseMatrixToRoom(link(to)), undefined, to);
    assert.equal(parseMatrixToRoomEvent(link(to)), undefined, to);
  });
  assert.equal(parseMatrixToUser('https://matrix.to.far.example/#/@ann:example.org'), undefined);
  [
    'https://example.org/#/@ann:example.org',
    'https://www.matrix.to/#/@ann:example.org',
    'see https://matrix.to/#/@ann:example.org',
  ].forEach((href) => {
    assert.equal(testMatrixTo(href), false, href);
    assert.equal(parseMatrixToUser(href), undefined, href);
  });
});
