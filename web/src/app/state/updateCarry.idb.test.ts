import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDefaultStore } from 'jotai';
import {
  draftKey,
  roomIdToHandedFilesAtomFamily,
  roomIdToUploadItemsAtomFamily,
  type TUploadItem,
} from './room/roomInputDrafts';

type UpdateCarry = typeof import('./updateCarry');

const held = new Map<string, string>();
let reloads = 0;
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    sessionStorage: {
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => held.set(key, value),
      removeItem: (key: string) => held.delete(key),
    },
    location: {
      reload: () => {
        reloads += 1;
      },
    },
    confirm: () => assert.fail('the files can be kept'),
  },
});

/** A page of its own: what a load has in memory is not there in the next. */
let loads = 0;
const load = async (): Promise<UpdateCarry> => {
  loads += 1;
  return import(`./updateCarry?load=${loads}`);
};

const account = '@avery:example.org';
const room = (name: string) => draftKey(account, `!${name}:example.org`, undefined, 'sign-in-1');
const picture = (name: string) => new File([name], name, { type: 'image/png' });
const named = (files: { name: string }[]) => files.map(({ name }) => name);
const store = getDefaultStore();
const handedTo = (key: string) => roomIdToHandedFilesAtomFamily(key);
const staged = (file: File, spoiler = false) =>
  ({
    id: file.name,
    file,
    originalFile: file,
    metadata: { markedAsSpoiler: spoiler },
  } as TUploadItem);

/** The page goes, with all it has in memory, and the next one starts. */
const update = async (carry: UpdateCarry): Promise<UpdateCarry> => {
  const before = reloads;
  await carry.carryOverAndReload();
  assert.equal(reloads, before + 1);
  Array.from(roomIdToHandedFilesAtomFamily.getParams()).forEach((key) =>
    store.set(handedTo(key), [])
  );
  Array.from(roomIdToUploadItemsAtomFamily.getParams()).forEach((key) => {
    const item = store.get(roomIdToUploadItemsAtomFamily(key));
    store.set(roomIdToUploadItemsAtomFamily(key), { type: 'DELETE', item });
  });
  const next = await load();
  next.restoreCarriedOver();
  return next;
};
/** Until what a page reads as it starts is here. */
const settled = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 50);
  });

test('files given to a room that has not taken them in yet wait there after an update', async () => {
  const shared = room('garden');
  const open = room('harbor');
  store.set(handedTo(shared), [picture('one.png'), picture('two.png')]);
  store.set(handedTo(open), [picture('late.png')]);
  store.set(roomIdToUploadItemsAtomFamily(open), {
    type: 'PUT',
    item: [staged(picture('board.png'), true)],
  });

  let page = await update(await load());
  await settled();
  assert.deepEqual(named(store.get(handedTo(shared))), ['one.png', 'two.png']);
  assert.equal(await store.get(handedTo(shared))[0].text(), 'one.png');
  assert.deepEqual(named(store.get(handedTo(open))), ['late.png']);
  // Those on the board go back to the board alone, with their marks.
  const board = await page.takeCarriedFiles(open, () => false);
  assert.deepEqual(
    board.map(({ file, spoiler }) => [file.name, spoiler]),
    [['board.png', true]]
  );
  assert.deepEqual(await page.takeCarriedFiles(shared, () => false), []);

  // Taken in, they come back no more; the others wait through a second update.
  store.set(handedTo(open), []);
  page = await update(page);
  await settled();
  assert.deepEqual(named(store.get(handedTo(shared))), ['one.png', 'two.png']);
  assert.deepEqual(store.get(handedTo(open)), []);
  assert.deepEqual(await page.takeCarriedFiles(open, () => false), []);
});

test('files on the board of a room that was not opened since wait through a second update', async () => {
  const away = room('orchard');
  store.set(roomIdToUploadItemsAtomFamily(away), {
    type: 'PUT',
    item: [staged(picture('map.png')), staged(picture('secret.png'), true)],
  });
  const page = await update(await update(await load()));
  const board = await page.takeCarriedFiles(away, () => false);
  assert.deepEqual(
    board.map(({ file, spoiler }) => [file.name, spoiler]),
    [
      ['map.png', false],
      ['secret.png', true],
    ]
  );
});
