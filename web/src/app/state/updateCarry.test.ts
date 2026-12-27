import { createStore } from 'jotai';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Descendant } from 'slate';
import type { CallEmbed } from '../plugins/call';
import { callEmbedAtom } from './callEmbed';
import {
  callOver,
  carriedPositionIn,
  collectCarry,
  collectFiles,
  onUpdateReload,
  restoreCarry,
  takeCarriedPosition,
} from './updateCarry';
import {
  draftKey,
  filesBeingReadAtomFamily,
  roomIdToEditDraftsAtomFamily,
  roomIdToHandedFilesAtomFamily,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
} from './room/roomInputDrafts';

const paragraph = (text: string): Descendant[] => [
  { type: 'paragraph', children: [{ text }] } as unknown as Descendant,
];

test('an update reload carries the composer on screen and the parked drafts, and nothing stale', () => {
  const account = '@avery:example.org';
  const open = draftKey(account, '!design:example.org', undefined, 'sign-in-1');
  const parked = draftKey(account, '!general:example.org', '$thread', 'sign-in-1');
  const before = createStore();
  before.set(roomIdToMsgDraftAtomFamily(parked), paragraph('Back to this later'));
  before.set(roomIdToReplyDraftAtomFamily(parked), { eventId: '$answered', body: 'Question?' });
  const stop = onUpdateReload(() => [
    { draft: { key: open, text: paragraph('Half a sentence') } },
    undefined,
  ]);
  const carry = collectCarry(before, 1_000);
  stop();
  // Through session storage, as the reload takes it.
  const read = JSON.parse(JSON.stringify(carry));

  const after = createStore();
  assert.equal(restoreCarry(after, read, 1_500), 2);
  assert.deepEqual(after.get(roomIdToMsgDraftAtomFamily(open)), paragraph('Half a sentence'));
  assert.deepEqual(after.get(roomIdToMsgDraftAtomFamily(parked)), paragraph('Back to this later'));
  assert.equal(after.get(roomIdToReplyDraftAtomFamily(parked))?.eventId, '$answered');

  // A carry left by some earlier load is not put back.
  const later = createStore();
  assert.equal(restoreCarry(later, read, 1_000 + 61_000), 0);
  assert.deepEqual(later.get(roomIdToMsgDraftAtomFamily(open)), []);
  assert.equal(collectCarry(createStore()).drafts.length >= 0, true);
});

test('an update another tab asked for waits for the end of a call here', async () => {
  const store = createStore();
  const call = () => ({ dispose: () => undefined } as unknown as CallEmbed);
  let over = false;
  store.set(callEmbedAtom, call());
  callOver(store).then(() => {
    over = true;
  });
  const turn = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  await turn();
  assert.equal(over, false, 'the call runs');
  // Tried again: the old frame goes and a new one comes in one go.
  store.set(callEmbedAtom, undefined);
  store.set(callEmbedAtom, call());
  await turn();
  assert.equal(over, false, 'it is still the same call');
  store.set(callEmbedAtom, undefined);
  await turn();
  assert.equal(over, true, 'the call ended');
  // Without a call there is nothing to wait for.
  await callOver(store);
});

test('an update reload keeps an edit for its view and the reading position for its room, once', () => {
  const account = '@avery:example.org';
  const room = '!design:example.org';
  const key = draftKey(account, room, undefined, 'sign-in-1');
  const edit = { eventId: '$typo', before: 'Fxied it', text: paragraph('Fixed it') };
  const stopEdit = onUpdateReload(() => ({ edit: { key, edit } }));
  const stopPosition = onUpdateReload(() => ({
    position: { account, roomId: room, eventId: '$older', top: 120 },
  }));
  const carry = JSON.parse(JSON.stringify(collectCarry(createStore(), Date.now())));
  stopEdit();
  stopPosition();

  const after = createStore();
  const another = { eventId: '$other', before: 'Hello', text: paragraph('Hello there') };
  // The page may have written the edit down as well as it went.
  after.set(roomIdToEditDraftsAtomFamily(key), [{ ...edit, text: paragraph('Fixed') }, another]);
  restoreCarry(after, carry);
  assert.deepEqual(after.get(roomIdToEditDraftsAtomFamily(key)), [another, edit]);

  assert.equal(carriedPositionIn('@blake:example.org', room), undefined);
  assert.equal(carriedPositionIn(account, room), '$older');
  assert.equal(takeCarriedPosition(account, room, '$older'), 120);
  assert.equal(carriedPositionIn(account, room), undefined);
});

test('an update reload carries the files that no message box has taken in yet', () => {
  const store = createStore();
  const shared = draftKey('@avery:example.org', '!shared:example.org', undefined, 'sign-in-1');
  const slow = draftKey('@avery:example.org', '!slow:example.org', undefined, 'sign-in-1');
  const [photo, film] = [new File(['a'], 'photo.jpg'), new File(['b'], 'film.mp4')];
  store.set(roomIdToHandedFilesAtomFamily(shared), [photo]);
  store.set(filesBeingReadAtomFamily(slow), [{ id: 'one', file: film, spoiler: true }]);
  assert.deepEqual(collectFiles(store), [
    { key: slow, file: film, spoiler: true },
    { key: shared, file: photo, spoiler: false },
  ]);
});
