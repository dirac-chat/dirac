import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fromMatrixUri,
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
  // The IDs of messages in rooms of an old version have slashes of their own.
  assert.deepEqual(
    parseMatrixToRoomEvent(
      getMatrixToRoomEvent('!harbor:example.org', '$a/b+c', ['example.org'], '$root')
    ),
    {
      roomIdOrAlias: '!harbor:example.org',
      viaServers: ['example.org'],
      eventId: '$a/b+c',
      threadRootId: '$root',
    }
  );
});

test('a link is read with percent signs and without', () => {
  assert.equal(parseMatrixToUser(link('%40ann%3Aexample.org')), '@ann:example.org');
  assert.equal(
    parseMatrixToRoom(link('%23harbor%3Aexample.org?via=example.net'))?.roomIdOrAlias,
    '#harbor:example.org'
  );
  assert.equal(
    parseMatrixToRoomEvent(link('%21harbor%3Aexample.org/%24message%3Aexample.org'))?.eventId,
    '$message:example.org'
  );
});

test('a person is named by the ID alone, whatever follows it', () => {
  ['@ann:example.org?via=example.org', '%40ann%3Aexample.org?via=a.example&via=b.example'].forEach(
    (to) => assert.equal(parseMatrixToUser(link(to)), '@ann:example.org', to)
  );
});

test('what names no one and nothing is none of these', () => {
  ['', 'nothing', '@ann', '!', '#harbor', '!har bor', '$message', '%', '?via=example.org'].forEach(
    (to) => {
      assert.equal(parseMatrixToUser(link(to)), undefined, to);
      assert.equal(parseMatrixToRoom(link(to)), undefined, to);
      assert.equal(parseMatrixToRoomEvent(link(to)), undefined, to);
    }
  );
  [
    'https://matrix.to.far.example/#/@ann:example.org',
    'https://example.org/#/@ann:example.org',
    'see https://matrix.to/#/@ann:example.org',
  ].forEach((href) => {
    assert.equal(testMatrixTo(href), false, href);
    assert.equal(parseMatrixToUser(href), undefined, href);
  });
});

test('a matrix: link leads where the same link of the web does', () => {
  const uris: [string, string | undefined][] = [
    ['matrix:u/ann:example.org?action=chat', '%40ann:example.org'],
    ['matrix:r/harbor:example.org', '%23harbor:example.org'],
    ['matrix:roomid/harbor:example.org?via=example.net', '!harbor:example.org?via=example.net'],
    ['MATRIX:roomid/harbor:example.org/e/message', '!harbor:example.org/%24message'],
    ['matrix:u/ann', undefined],
    ['matrix:x/ann:example.org', undefined],
    ['matrix:constructor/ann:example.org', undefined],
    ['matrix:u/ann:example.org/e/message', undefined],
    ['matrix:', undefined],
  ];
  uris.forEach(([uri, to]) => assert.equal(fromMatrixUri(uri), to && link(to), uri));
});
