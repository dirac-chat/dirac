import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore, getDefaultStore } from 'jotai';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { line } from '../../../../tests/support/slateEditor';
import { retireSignIn, watchSignIns } from '../signIns';
import { draftPlaceOf } from './draftKey';
import {
  anyFilesWaiting,
  draftHoldsSomething,
  draftKey,
  draftKeyNow,
  filesBeingReadAtomFamily,
  forgetDrafts,
  keepLastMsgDraft,
  keepLiveMsgDraft,
  lastMsgDraft,
  refreshDraftsAtom,
  restoreDraftWordsAtom,
  roomIdToEditDraftsAtomFamily,
  roomIdToHandedFilesAtomFamily,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
  signInOfDraft,
  waitingWords,
} from './roomInputDrafts';

const ME = '@me:example.org';
const ROOM = '!room:example.org';
const words = [line('Not yet')];
const TEXT = 'dirac.draft.text:';
const REPLY = 'dirac.draft.reply:';
const EDIT = 'dirac.draft.edit:';

const device = new Map<string, string>();
const storage = {
  get length() {
    return device.size;
  },
  key: (index: number) => Array.from(device.keys())[index] ?? null,
  getItem: (key: string) => device.get(key) ?? null,
  setItem: (key: string, value: string) => {
    device.set(key, value);
  },
  removeItem: (key: string) => {
    device.delete(key);
  },
};
Object.assign(globalThis, { localStorage: storage });
const drafts = () => Array.from(device.keys()).filter((key) => key.startsWith('dirac.draft.'));

test('a place has the name under which people have their drafts', () => {
  assert.equal(draftKey(ME, ROOM), `"${ME}" ["${ROOM}",null,null]`);
  assert.equal(draftKey('@a:b', '!r:b', undefined, 's1'), '"@a:b" ["!r:b",null,"s1"]');
  const key = draftKey(ME, ROOM, '$thread', 's1');
  assert.equal(key, `"${ME}" ["${ROOM}","$thread","s1"]`);
  assert.deepEqual(draftPlaceOf(key), {
    account: ME,
    roomId: ROOM,
    threadRootId: '$thread',
    signIn: 's1',
  });
  // Whatever stands in an ID, and what is no name at all.
  assert.equal(draftPlaceOf(draftKey('@a [b"', '!x [y'))?.account, '@a [b"');
  [
    '',
    'dirac',
    '"@a:b"',
    '"@a:b" {"room":1}',
    '"@a:b" [1,null,null]',
    '1 ["!r",null,null]',
  ].forEach((no) => assert.equal(signInOfDraft(no), undefined));
});

test('drafts are written down as they change, and an empty one leaves nothing', () => {
  const store = createStore();
  const key = draftKey(ME, ROOM, undefined, 'writes');
  const reply = { userId: ME, eventId: '$one', body: 'Question' };
  const edit = { eventId: '$one', before: 'x', text: words };
  store.set(roomIdToMsgDraftAtomFamily(key), words);
  store.set(roomIdToReplyDraftAtomFamily(key), reply);
  store.set(roomIdToEditDraftsAtomFamily(key), [edit]);
  assert.deepEqual(JSON.parse(device.get(TEXT + key) ?? ''), words);
  assert.deepEqual(JSON.parse(device.get(REPLY + key) ?? ''), reply);
  assert.deepEqual(JSON.parse(device.get(EDIT + key) ?? ''), [edit]);

  store.set(roomIdToMsgDraftAtomFamily(key), []);
  store.set(roomIdToReplyDraftAtomFamily(key), undefined);
  store.set(roomIdToEditDraftsAtomFamily(key), []);
  assert.deepEqual(drafts(), []);

  // An open box keeps its words itself, and only has them written down.
  keepLiveMsgDraft(key, words);
  assert.deepEqual(JSON.parse(device.get(TEXT + key) ?? ''), words);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), []);
  keepLiveMsgDraft(key, []);
  assert.deepEqual(drafts(), []);
});

test('what the device has is there at once, and what cannot be read is no draft', () => {
  const store = createStore();
  const kept = draftKey(ME, ROOM, '$kept', 'reads');
  device.set(TEXT + kept, JSON.stringify(words));
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(kept)), words);

  ['{', 'null', '{"a":1}', '"text"', '[1]'].forEach((stored, index) => {
    const key = draftKey(ME, ROOM, `$bad${index}`, 'reads');
    [TEXT, REPLY, EDIT].forEach((kind) => device.set(kind + key, stored));
    assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), []);
    assert.equal(store.get(roomIdToReplyDraftAtomFamily(key)), undefined);
    assert.deepEqual(store.get(roomIdToEditDraftsAtomFamily(key)), []);
  });
  device.clear();
});

test('a device without a storage keeps drafts as long as the page', () => {
  const store = createStore();
  const refuse = () => {
    throw new Error('The storage is full');
  };
  Object.assign(globalThis, { localStorage: { ...storage, getItem: refuse, setItem: refuse } });
  const key = draftKey(ME, ROOM, '$full', 'full');
  store.set(roomIdToMsgDraftAtomFamily(key), words);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), words);
  Object.assign(globalThis, { localStorage: storage });
  assert.deepEqual(drafts(), []);
});

test('nothing is written for a sign-in that ended', () => {
  const store = getDefaultStore();
  const key = draftKey(ME, ROOM, undefined, 'over');
  store.set(roomIdToMsgDraftAtomFamily(key), words);
  // Of a room that was not opened since the app was started.
  const unopened = draftKey(ME, '!other:example.org', undefined, 'over');
  device.set(TEXT + unopened, JSON.stringify(words));
  retireSignIn('over');
  forgetDrafts('over');
  assert.deepEqual(drafts(), []);

  // The box that is just leaving puts its words away.
  store.set(roomIdToMsgDraftAtomFamily(key), words);
  keepLiveMsgDraft(key, words);
  store.set(roomIdToHandedFilesAtomFamily(key), [new File(['x'], 'x.txt')]);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), []);
  assert.deepEqual(store.get(roomIdToHandedFilesAtomFamily(key)), []);
  assert.deepEqual(drafts(), []);
  assert.equal(store.set(restoreDraftWordsAtom, key, words), false);
});

test('a recovered sign-in has the drafts of the one before it, but keeps its own', () => {
  const store = getDefaultStore();
  const other = '!other:example.org';
  const [before, after] = ['before', 'after'].map((signIn) =>
    draftKey(ME, ROOM, undefined, signIn)
  );
  const [otherBefore, otherAfter] = ['before', 'after'].map((signIn) =>
    draftKey(ME, other, undefined, signIn)
  );
  const own = [line('Mine already')];
  store.set(roomIdToMsgDraftAtomFamily(before), words);
  store.set(roomIdToHandedFilesAtomFamily(before), [new File(['x'], 'handed.txt')]);
  store.set(filesBeingReadAtomFamily(before), [
    { id: 'slow', file: new File(['y'], 'slow.txt'), spoiler: false },
  ]);
  store.set(roomIdToHandedFilesAtomFamily(after), [new File(['z'], 'own.txt')]);
  store.set(roomIdToMsgDraftAtomFamily(otherAfter), own);
  device.set(TEXT + otherBefore, JSON.stringify(words));

  const summary = {
    slot: 's1',
    account: ME,
    phase: 'ready',
    signIn: 'after',
    deviceId: 'DEVICE',
    replacedSignIns: ['before'],
  } as unknown as AccountSummary;
  const stop = watchSignIns(
    () => [summary],
    () => () => {}
  );
  stop();
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(after)), words);
  assert.deepEqual(
    store.get(roomIdToHandedFilesAtomFamily(after)).map(({ name }) => name),
    ['own.txt', 'slow.txt', 'handed.txt']
  );
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(otherAfter)), own);
  assert.deepEqual(drafts().sort(), [TEXT + after, TEXT + otherAfter].sort());
  // Who still goes by the old name is told the new one.
  assert.equal(draftKeyNow(before), after);
  assert.equal(draftKeyNow(after), after);
  store.set(roomIdToHandedFilesAtomFamily(after), []);
  forgetDrafts('after');
});

test('files that are still being read are files that wait', () => {
  const store = createStore();
  const key = draftKey(ME, ROOM, '$slow', 'waits');
  assert.equal(anyFilesWaiting(store), false);
  store.set(filesBeingReadAtomFamily(key), [
    { id: 'slow', file: new File(['y'], 'slow.txt'), spoiler: false },
  ]);
  assert.equal(anyFilesWaiting(store), true);
  assert.equal(draftHoldsSomething(store.get, key), true);
  assert.equal(store.set(restoreDraftWordsAtom, key, words), false);
  store.set(filesBeingReadAtomFamily(key), []);
  assert.equal(anyFilesWaiting(store), false);
  // A reply is no hindrance to words that come back, and stays.
  const reply = { eventId: '$one', body: 'Question' };
  store.set(roomIdToReplyDraftAtomFamily(key), reply);
  assert.equal(store.set(restoreDraftWordsAtom, key, words), true);
  assert.deepEqual(store.get(roomIdToReplyDraftAtomFamily(key)), reply);
});

test('what another page left in a place, or took from it, is known as it is opened', () => {
  const store = createStore();
  const key = draftKey(ME, ROOM, '$shared', 'tabs');
  const theirs = [line('From the other tab')];
  const reply = { eventId: '$one', body: 'Question' };
  const edit = { eventId: '$one', before: 'x', text: words };
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), []);
  assert.equal(store.get(roomIdToReplyDraftAtomFamily(key)), undefined);
  assert.deepEqual(store.get(roomIdToEditDraftsAtomFamily(key)), []);
  device.set(TEXT + key, JSON.stringify(theirs));
  device.set(REPLY + key, JSON.stringify(reply));
  device.set(EDIT + key, JSON.stringify([edit]));
  assert.deepEqual(waitingWords(store, key), theirs);
  // Nothing is put over it before it is opened either.
  assert.equal(store.set(restoreDraftWordsAtom, key, words), false);
  store.set(refreshDraftsAtom, key);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), theirs);
  assert.deepEqual(store.get(roomIdToReplyDraftAtomFamily(key)), reply);
  assert.deepEqual(store.get(roomIdToEditDraftsAtomFamily(key)), [edit]);

  // There it was all sent since.
  device.clear();
  store.set(refreshDraftsAtom, key);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), []);
  assert.equal(store.get(roomIdToReplyDraftAtomFamily(key)), undefined);
  assert.deepEqual(store.get(roomIdToEditDraftsAtomFamily(key)), []);
});

test('the words of an open box go in beside what another page put away', () => {
  const store = createStore();
  const key = draftKey(ME, ROOM, '$open', 'tabs');
  const theirs = [line('From the other tab')];
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), []);
  // Its own words are no news to a page, and are not in its box a second time.
  keepLiveMsgDraft(key, words);
  store.set(refreshDraftsAtom, key);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), []);

  device.set(TEXT + key, JSON.stringify(theirs));
  keepLiveMsgDraft(key, words);
  keepLiveMsgDraft(key, []);
  assert.deepEqual(JSON.parse(device.get(TEXT + key) ?? ''), theirs);
  keepLastMsgDraft(key, words);
  assert.deepEqual(JSON.parse(device.get(TEXT + key) ?? ''), [...theirs, ...words]);
  // Whoever comes back from there finds what became of them.
  assert.deepEqual(lastMsgDraft(key), [...theirs, ...words]);
  device.clear();
  assert.deepEqual(lastMsgDraft(key), []);
});

test('what only the page has is not lost to what the device has', () => {
  const store = createStore();
  const key = draftKey(ME, ROOM, '$both', 'tabs');
  const before = [line('Before')];
  const theirs = [line('From the other tab')];
  store.set(roomIdToMsgDraftAtomFamily(key), before);
  const full = () => {
    throw new Error('The storage is full');
  };
  Object.assign(globalThis, { localStorage: { ...storage, setItem: full } });
  store.set(roomIdToMsgDraftAtomFamily(key), words);
  // The device still has the words of before: they are not news.
  store.set(refreshDraftsAtom, key);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), words);
  assert.equal(lastMsgDraft(key), undefined);
  Object.assign(globalThis, { localStorage: storage });

  device.set(TEXT + key, JSON.stringify(theirs));
  store.set(refreshDraftsAtom, key);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), [...theirs, ...words]);
  assert.deepEqual(JSON.parse(device.get(TEXT + key) ?? ''), [...theirs, ...words]);
  store.set(refreshDraftsAtom, key);
  assert.deepEqual(store.get(roomIdToMsgDraftAtomFamily(key)), [...theirs, ...words]);
  device.clear();
});
