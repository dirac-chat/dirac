import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDefaultStore } from 'jotai';
import type { Descendant } from 'slate';
import {
  draftKey,
  roomIdToHandedFilesAtomFamily,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  type TUploadItem,
} from './room/roomInputDrafts';
import { retireSignIn } from './signIns';

type UpdateCarry = typeof import('./updateCarry');

const held = new Map<string, string>();
let reloads = 0;
let confirm = (): boolean => assert.fail('the files can be kept');
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    sessionStorage: {
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => held.set(key, value),
      removeItem: (key: string) => held.delete(key),
    },
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    location: {
      reload: () => {
        reloads += 1;
      },
    },
    confirm: () => confirm(),
  },
});

/** A page of its own: what a load has in memory is not there in the next. */
let loads = 0;
const load = async (): Promise<UpdateCarry> => {
  loads += 1;
  return import(`./updateCarry?load=${loads}`);
};

const account = '@avery:example.org';
const room = (name: string, signIn = 'sign-in-1') =>
  draftKey(account, `!${name}:example.org`, undefined, signIn);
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
const update = async (
  carry: UpdateCarry,
  meanwhile: () => void = () => undefined
): Promise<UpdateCarry> => {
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
  meanwhile();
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
  let page = await update(await load());
  // Its composer asks for them just as the next update begins.
  page.takeCarriedFiles(away, () => false);
  page = await update(page);
  const board = await page.takeCarriedFiles(away, () => false);
  assert.deepEqual(
    board.map(({ file, spoiler }) => [file.name, spoiler]),
    [
      ['map.png', false],
      ['secret.png', true],
    ]
  );
});

test('files of a sign-in that ended are not kept', async () => {
  const before = room('garden', 'sign-in-2');
  const during = room('garden', 'sign-in-3');
  const board = room('harbor', 'sign-in-2');
  store.set(handedTo(during), [picture('during.png')]);
  store.set(roomIdToUploadItemsAtomFamily(board), {
    type: 'PUT',
    item: [staged(picture('board.png'))],
  });
  let page = await update(await load());
  await settled();
  // Signed out before the next update, with a room that was not opened since.
  retireSignIn('sign-in-2');
  store.set(handedTo(before), [picture('before.png')]);
  // The other one while the page loads.
  page = await update(page, () => retireSignIn('sign-in-3'));
  await settled();
  assert.deepEqual(store.get(handedTo(before)), []);
  assert.deepEqual(store.get(handedTo(during)), []);
  assert.deepEqual(await page.takeCarriedFiles(board, () => false), []);
});

test('a storage that never opens does not hold the update', async (t) => {
  const waiting = room('meadow');
  store.set(handedTo(waiting), [picture('kept.png')]);
  const page = await load();
  let asked = 0;
  const before = confirm;
  t.mock.method(indexedDB, 'open', () => ({}));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    confirm = before;
    store.set(handedTo(waiting), []);
  });
  confirm = () => {
    asked += 1;
    return false;
  };
  const reloadsBefore = reloads;
  const go = async () => {
    let over = false;
    const reload = page.carryOverAndReload().then(() => {
      over = true;
    });
    for (let second = 0; second < 10 && !over; second += 1) {
      t.mock.timers.tick(1_000);
      // What the update does between its waits.
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
    assert.equal(over, true);
    await reload;
  };
  await go();
  // The user is asked, and may keep the page with its files.
  assert.equal(asked, 1);
  assert.equal(reloads, reloadsBefore);
  assert.equal(page.reloadStage(), false);
  assert.deepEqual(named(store.get(handedTo(waiting))), ['kept.png']);

  // Or goes on without them, with the words written during the wait.
  const words = [{ children: [{ text: 'written meanwhile' }] }] as Descendant[];
  confirm = () => {
    store.set(roomIdToMsgDraftAtomFamily(waiting), words);
    return true;
  };
  await go();
  assert.equal(reloads, reloadsBefore + 1);
  assert.deepEqual(JSON.parse(held.get('dirac.updateCarry') ?? '').drafts, [
    { key: waiting, text: words },
  ]);
});
