import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from 'jotai';
import {
  draftKey,
  filesBeingReadAtomFamily,
  roomIdToUploadItemsAtomFamily,
  type TUploadItem,
} from '../../../state/room/roomInputDrafts';
import { anyFilesBeingRead } from '../../../utils/filesBeingRead';
import { dropBeingReadAtom, readFilesFor, waitingSendAtomFamily } from './readFiles';

const file = (name: string) => new File([name], name);
const itemOf = (one: File): TUploadItem => ({
  id: `built ${one.name}`,
  file: one,
  originalFile: one,
  metadata: { markedAsSpoiler: false },
  animatedThumbnail: { status: 'idle' },
});

/** Reads each file only once it is told to. */
const reader = () => {
  const done = new Map<string, (item: TUploadItem | undefined) => void>();
  const files = new Map<string, File>();
  return {
    build: ([one]: File[]) =>
      new Promise<(TUploadItem | undefined)[]>((resolve) => {
        files.set(one.name, one);
        done.set(one.name, (item) => resolve([item]));
      }),
    finish: (name: string) => done.get(name)?.(itemOf(files.get(name) as File)),
    fail: (name: string) => done.get(name)?.(undefined),
  };
};

let places = 0;
const setUp = () => {
  const store = createStore();
  places += 1;
  const key = draftKey('@me:example.org', `!room${places}:example.org`);
  const read = reader();
  const given = (...names: string[]) =>
    readFilesFor(
      store,
      key,
      names.map((name) => ({ file: file(name) })),
      read.build
    );
  return {
    store,
    key,
    read,
    given,
    board: () =>
      store.get(roomIdToUploadItemsAtomFamily(key)).map((item) => (item.file as File).name),
    reading: () => store.get(filesBeingReadAtomFamily(key)),
  };
};

test('files come to the board together, in the order they were given', async () => {
  const { given, read, board, reading, store, key } = setUp();
  const all = given('a', 'b', 'c');
  const ids = reading().map(({ id }) => id);
  assert.equal(ids.length, 3);
  read.finish('c');
  read.finish('a');
  await new Promise(setImmediate);
  assert.deepEqual(board(), []);
  read.finish('b');
  assert.deepEqual(await all, []);
  assert.deepEqual(board(), ['a', 'b', 'c']);
  assert.deepEqual(reading(), []);
  // The cards that stood for them are theirs.
  assert.deepEqual(
    store.get(roomIdToUploadItemsAtomFamily(key)).map(({ id }) => id),
    ids
  );
});

test('one that cannot be read is named, and the others come', async () => {
  const { given, read, board, store, key } = setUp();
  store.set(waitingSendAtomFamily(key), { words: '[]', gotFile: false });
  const all = given('a', 'b');
  read.fail('a');
  read.finish('b');
  assert.deepEqual(await all, ['a']);
  assert.deepEqual(board(), ['b']);
  assert.deepEqual(store.get(waitingSendAtomFamily(key)), { words: '[]', gotFile: true });
});

test('one whose reading never ends can be taken off, and holds up no other', async () => {
  const { given, read, board, reading, store, key } = setUp();
  const all = given('stuck', 'b');
  store.set(waitingSendAtomFamily(key), { words: '[]', gotFile: false });
  read.finish('b');
  await new Promise(setImmediate);
  assert.deepEqual(board(), []);
  assert.equal(anyFilesBeingRead(), true);
  const [stuck] = reading();
  store.set(dropBeingReadAtom, key, [stuck.id]);
  // It is not told of as one that could not be read.
  assert.deepEqual(await all, []);
  assert.deepEqual(board(), ['b']);
  assert.deepEqual(reading(), []);
  assert.equal(anyFilesBeingRead(), false);
  // What was to be sent with it does not go by itself.
  assert.equal(store.get(waitingSendAtomFamily(key)), undefined);
  read.finish('stuck');
  await new Promise(setImmediate);
  assert.deepEqual(board(), ['b']);
});

test('a file carried over a reload is still behind its spoiler', async () => {
  const { store, key, read } = setUp();
  const all = readFilesFor(store, key, [{ file: file('a'), spoiler: true }], read.build);
  read.finish('a');
  await all;
  const [item] = store.get(roomIdToUploadItemsAtomFamily(key));
  assert.equal(item.metadata.markedAsSpoiler, true);
});
