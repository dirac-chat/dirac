import { createStore } from 'jotai';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Descendant } from 'slate';
import { textToDraft, stageShareToRoom } from '../../features/share/stageShare';
import {
  clearRoomInputDrafts,
  draftKey,
  forgetDrafts,
  restoreRoomInputDraftAtom,
  roomIdToMsgDraftAtomFamily,
  roomIdToEditDraftsAtomFamily,
  roomIdToReplyDraftAtomFamily,
  roomIdToHandedFilesAtomFamily,
  roomIdToUploadItemsAtomFamily,
  TUploadItem,
} from './roomInputDrafts';

test('isolates text, replies, files, and incoming shares across accounts and views', async () => {
  const first = '@first:example.org';
  const second = '@second:example.org';
  const room = '!room:example.org';
  const thread = '$thread';
  const store = createStore();
  const reply = { userId: second, eventId: '$target', body: 'Question', threadRoot: thread };
  const file = new File(['draft'], 'draft.txt');
  const item: TUploadItem = {
    id: 'draft-file',
    file,
    originalFile: file,
    encInfo: undefined,
    metadata: { markedAsSpoiler: false },
    animatedThumbnail: { status: 'idle' },
  };
  [undefined, thread].forEach((root) => {
    const key = draftKey(first, room, root);
    store.set(roomIdToMsgDraftAtomFamily(key), textToDraft('private text'));
    store.set(roomIdToReplyDraftAtomFamily(key), reply);
    store.set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item });
    const other = draftKey(second, room, root);
    assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(other)), []);
    assert.equal(store.get(roomIdToReplyDraftAtomFamily(other)), undefined);
    assert.deepEqual(store.get(roomIdToUploadItemsAtomFamily(other)), []);
  });

  await stageShareToRoom(store, second, room, { files: [], text: 'shared text' });
  const main = draftKey(second, room);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(main)), textToDraft('shared text'));
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(draftKey(second, room, thread))), []);

  clearRoomInputDrafts(store, first);
  [undefined, thread].forEach((root) => {
    const key = draftKey(first, room, root);
    assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), []);
    assert.equal(store.get(roomIdToReplyDraftAtomFamily(key)), undefined);
    assert.deepEqual(store.get(roomIdToUploadItemsAtomFamily(key)), []);
  });
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(main)), textToDraft('shared text'));
});

test('a canceled message goes back only to a draft with nothing in it', () => {
  const store = createStore();
  const file = new File(['draft'], 'draft.txt');
  const item: TUploadItem = {
    id: 'draft-file',
    file,
    originalFile: file,
    encInfo: undefined,
    metadata: { markedAsSpoiler: false },
    animatedThumbnail: { status: 'idle' },
  };
  const reply = { userId: '@ada:example.org', eventId: '$target', body: 'Question' };
  const back = textToDraft('canceled');
  const occupied: [string, (key: string) => void][] = [
    ['text', (key) => store.set(roomIdToMsgDraftAtomFamily(key), textToDraft('newer'))],
    ['reply', (key) => store.set(roomIdToReplyDraftAtomFamily(key), reply)],
    ['file', (key) => store.set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item })],
    ['shared', (key) => store.set(roomIdToHandedFilesAtomFamily(key), [file])],
  ];
  occupied.forEach(([what, fill]) => {
    const key = draftKey('@back:example.org', `!${what}:example.org`);
    fill(key);
    const before = store.get(roomIdToMsgDraftAtomFamily(key));
    const old = { ...item, id: 'old-file' };
    assert.equal(
      store.set(restoreRoomInputDraftAtom, key, back, { ...reply, body: 'Old' }, [old]),
      false
    );
    assert.equal(store.get(roomIdToMsgDraftAtomFamily(key)), before, what);
    assert.ok(!store.get(roomIdToUploadItemsAtomFamily(key)).includes(old), what);
    assert.notEqual(store.get(roomIdToReplyDraftAtomFamily(key))?.body, 'Old');
  });
  const empty = draftKey('@back:example.org', '!empty:example.org');
  assert.equal(store.set(restoreRoomInputDraftAtom, empty, back, reply, [item]), true);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(empty)), back);
  assert.deepEqual(store.get(roomIdToUploadItemsAtomFamily(empty)), [item]);
  assert.deepEqual(store.get(roomIdToReplyDraftAtomFamily(empty)), reply);
});

const draft = (text: string) =>
  [{ type: 'paragraph', children: [{ text }] }] as unknown as Descendant[];

test("a sign-in's drafts are its own, and go when it ends", () => {
  const store = createStore();
  const room = '!room:example.org';
  const first = draftKey('@me:example.org', room, undefined, 'first');
  const second = draftKey('@me:example.org', room, undefined, 'second');
  assert.notEqual(first, second, 'the same room, another sign-in of the same user');
  store.set(roomIdToMsgDraftAtomFamily(first), draft('hi'));
  store.set(roomIdToReplyDraftAtomFamily(first), {
    userId: '@me:example.org',
    eventId: '$event',
    body: 'quoted',
  });
  const edit = { eventId: '$event', before: '["hi",null]', text: draft('hi there') };
  store.set(roomIdToEditDraftsAtomFamily(first), [edit]);
  store.set(roomIdToEditDraftsAtomFamily(second), [edit]);
  store.set(roomIdToMsgDraftAtomFamily(second), draft('kept'));
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(second)).length, 1);

  forgetDrafts('first');
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(first)), []);
  assert.equal(store.get(roomIdToReplyDraftAtomFamily(first)), undefined);
  assert.deepEqual(store.get(roomIdToUploadItemsAtomFamily(first)), []);
  assert.deepEqual(store.get(roomIdToEditDraftsAtomFamily(first)), []);
  assert.equal(store.get(roomIdToMsgDraftAtomFamily(second)).length, 1, 'the other stays');
  assert.deepEqual(store.get(roomIdToEditDraftsAtomFamily(second)), [edit]);
});
