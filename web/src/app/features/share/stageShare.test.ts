import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from 'jotai';
import { stageShareToRoom, textToDraft } from './stageShare';
import {
  draftKey,
  forgetDrafts,
  roomIdToHandedFilesAtomFamily,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
} from '../../state/room/roomInputDrafts';

const alice = '@alice:example.org';
const bob = '@bob:example.com';
const room = '!room:example.org';

test('shared files are handed to the composer, which takes them in as picked files', () => {
  const store = createStore();
  const photo = new File([new Uint8Array(16)], 'photo.heic', { type: 'image/heic' });
  const note = new File(['hello'], 'note.txt', { type: 'text/plain' });
  stageShareToRoom(store, alice, room, { files: [photo, note] }, 'sign-in-a');
  const key = draftKey(alice, room, undefined, 'sign-in-a');
  // Not on the board as they came: the composer's intake converts a HEIC to
  // JPEG and strips a picture's location before it is staged.
  assert.deepEqual(store.get(roomIdToUploadItemsAtomFamily(key)), []);
  assert.deepEqual(store.get(roomIdToHandedFilesAtomFamily(key)), [photo, note]);
});

test('a share goes to the account and sign-in it was placed in, and nowhere else', () => {
  const store = createStore();
  const photo = new File([new Uint8Array(4)], 'a.jpg', { type: 'image/jpeg' });
  stageShareToRoom(store, bob, room, { files: [photo], text: 'look' }, 'sign-in-b');
  const there = draftKey(bob, room, undefined, 'sign-in-b');
  assert.deepEqual(store.get(roomIdToHandedFilesAtomFamily(there)), [photo]);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(there)), textToDraft('look'));
  [
    draftKey(alice, room, undefined, 'sign-in-a'),
    draftKey(bob, room, undefined, 'sign-in-old'),
    draftKey(bob, room, '$thread', 'sign-in-b'),
  ].forEach((elsewhere) => {
    assert.deepEqual(store.get(roomIdToHandedFilesAtomFamily(elsewhere)), []);
    assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(elsewhere)), []);
  });
});

test('a second share joins what the room already holds, and the draft is kept', () => {
  const store = createStore();
  const key = draftKey(alice, room, undefined, 'sign-in-a');
  store.set(roomIdToMsgDraftAtomFamily(key), textToDraft('half written'));
  const first = new File(['1'], 'one.png', { type: 'image/png' });
  const second = new File(['2'], 'two.png', { type: 'image/png' });
  stageShareToRoom(store, alice, room, { files: [first] }, 'sign-in-a');
  stageShareToRoom(
    store,
    alice,
    room,
    { files: [second], text: 'https://example.org' },
    'sign-in-a'
  );
  assert.deepEqual(store.get(roomIdToHandedFilesAtomFamily(key)), [first, second]);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), [
    { type: 'paragraph', children: [{ text: 'half written' }, { text: ' https://example.org' }] },
  ]);
});

test('files handed to a sign-in that ends go with it', () => {
  const store = createStore();
  const key = draftKey(alice, room, undefined, 'sign-in-gone');
  stageShareToRoom(store, alice, room, { files: [new File(['x'], 'x.txt')] }, 'sign-in-gone');
  assert.equal(store.get(roomIdToHandedFilesAtomFamily(key)).length, 1);
  forgetDrafts('sign-in-gone');
  assert.deepEqual(store.get(roomIdToHandedFilesAtomFamily(key)), []);
});
