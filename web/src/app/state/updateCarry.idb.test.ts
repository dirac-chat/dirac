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
import { HostFile, isHostFile } from '../../backend/hostFile';
import { anyFilesBeingRead, readingFiles } from '../utils/filesBeingRead';
import { followSendsInHand } from '../utils/updateHold';

type UpdateCarry = typeof import('./updateCarry');

const held = new Map<string, string>();
let reloads = 0;
/** What a page does once its start is long over. */
const later: (() => void)[] = [];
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
    setTimeout: (run: () => void) => later.push(run),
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

/** The page went, with all it had in memory; the next one starts. */
const nextPage = async (meanwhile: () => void = () => undefined): Promise<UpdateCarry> => {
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
const update = async (carry: UpdateCarry, meanwhile?: () => void): Promise<UpdateCarry> => {
  const before = reloads;
  await carry.carryOverAndReload();
  assert.equal(reloads, before + 1);
  return nextPage(meanwhile);
};

/** The app still has the copies of what was shared to it. */
Object.assign(globalThis, { fetch: async () => ({ status: 206 }) });

/** What the app was asked, and how it answers. */
type Restarted = { carry: string; shares: string[] };
const restarts: Restarted[] = [];
Object.assign(window, {
  __TAURI_INTERNALS__: {
    convertFileSrc: (path: string, scheme: string) => `http://${scheme}.localhost/${path}`,
    invoke: async (command: string, args: Restarted) => {
      assert.equal(command, 'plugin:dirac-host-tauri|restart');
      restarts.push(args);
    },
  },
});
/** The app starts again as a whole: only what it was given is there. */
const restart = async (carry: UpdateCarry): Promise<UpdateCarry> => {
  await carry.carryOverAndRestart(true, () => assert.fail('the files can be kept'));
  const given = restarts[restarts.length - 1];
  assert.ok(given);
  held.clear();
  held.set('dirac.updateCarry', given.carry);
  return nextPage();
};
/** How many carries lie in the storage. */
const stored = () =>
  new Promise<number>((resolve, reject) => {
    const opened = indexedDB.open('dirac-update-carry', 1);
    opened.onerror = () => reject(opened.error);
    opened.onsuccess = () => {
      const count = opened.result.transaction('files').objectStore('files').count();
      count.onsuccess = () => {
        opened.result.close();
        resolve(count.result);
      };
    };
  });
const pause = (ms = 50) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
/** Until what a page reads as it starts is here, however busy the machine is. */
const settled = async () => {
  while (anyFilesBeingRead()) {
    // eslint-disable-next-line no-await-in-loop
    await pause(10);
  }
  await pause();
};
/** Until nothing is left in the storage. */
const emptied = async () => {
  const until = performance.now() + 20_000;
  // eslint-disable-next-line no-await-in-loop
  while ((await stored()) > 0 && performance.now() < until) await pause(10);
  assert.equal(await stored(), 0);
};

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

test('files wait again after the app restarts, shared ones by their copies', async () => {
  const shared = room('jetty');
  const board = room('lighthouse');
  const film = new HostFile(
    '4f0c-film',
    'http://gone.localhost/share/4f0c-film',
    'film.mp4',
    'video/mp4',
    7_000_000
  );
  const photo = new HostFile(
    '4f0c-photo',
    'http://gone.localhost/share/x',
    'a.jpg',
    'image/jpeg',
    9
  );
  store.set(handedTo(shared), [film, picture('picked.png')]);
  store.set(roomIdToUploadItemsAtomFamily(board), { type: 'PUT', item: [staged(photo, true)] });

  const page = await restart(await load());
  await settled();
  assert.deepEqual([...(restarts[restarts.length - 1]?.shares ?? [])].sort(), [
    '4f0c-film',
    '4f0c-photo',
  ]);
  const [again, picked] = store.get(handedTo(shared));
  assert.ok(isHostFile(again));
  assert.deepEqual(
    [again.share, again.name, again.type, again.size, again.whole, again.url],
    [
      '4f0c-film',
      'film.mp4',
      'video/mp4',
      7_000_000,
      true,
      'http://dirac-media.localhost/share/4f0c-film',
    ]
  );
  assert.equal(await picked.text(), 'picked.png');
  const [back] = await page.takeCarriedFiles(board, () => false);
  assert.ok(isHostFile(back.file));
  assert.deepEqual([back.file.share, back.spoiler], ['4f0c-photo', true]);
  // Nothing of them stays behind.
  await emptied();
  store.set(handedTo(shared), []);
});

test('files that cannot be kept are asked about before a restart', async (t) => {
  const waiting = room('mill');
  store.set(handedTo(waiting), [picture('large.png')]);
  const page = await load();
  t.mock.method(indexedDB, 'open', () => {
    throw new DOMException('no space', 'QuotaExceededError');
  });
  const before = restarts.length;
  let asked = 0;
  const answer = (yes: boolean) => async (without: string) => {
    assert.equal(without, 'files');
    asked += 1;
    return yes;
  };
  await page.carryOverAndRestart(true, answer(false));
  assert.deepEqual([asked, restarts.length, page.reloadStage()], [1, before, false]);
  assert.deepEqual(named(store.get(handedTo(waiting))), ['large.png']);
  await page.carryOverAndRestart(true, answer(true));
  assert.deepEqual([asked, restarts.length], [2, before + 1]);
  assert.deepEqual(restarts[restarts.length - 1]?.shares, []);
  assert.equal(JSON.parse(restarts[restarts.length - 1]?.carry ?? '').files, undefined);
  store.set(handedTo(waiting), []);
});

test('files the next start cannot use do not stay in the storage', async (t) => {
  const waiting = room('quarry');
  const keep = async () => {
    store.set(handedTo(waiting), [picture('left.png')]);
    await (await load()).carryOverAndReload();
    assert.equal(await stored(), 1);
  };
  // The start cannot read them.
  await keep();
  const get = t.mock.method(IDBObjectStore.prototype, 'get', () => {
    throw new DOMException('cannot be read', 'DataError');
  });
  await nextPage();
  await settled();
  get.mock.restore();
  assert.deepEqual(store.get(handedTo(waiting)), []);
  await emptied();

  // The start knows nothing of them: once no other page can be on its way to them.
  await keep();
  held.clear();
  await nextPage();
  await settled();
  assert.equal(await stored(), 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 60_000 });
  later[later.length - 1]();
  await emptied();
});

test('a restart waits for a message on its way, but not for ever', async (t) => {
  const page = await load();
  let inHand = true;
  t.after(followSendsInHand(() => inHand));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seconds = async (count: number) => {
    for (let half = 0; half < count * 2; half += 1) {
      t.mock.timers.tick(500);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
  };
  const never = () => assert.fail('no file waits');
  const before = restarts.length;
  page.carryOverAndRestart(true, never);
  await seconds(4);
  assert.equal(restarts.length, before);
  inHand = false;
  await seconds(1);
  assert.equal(restarts.length, before + 1);

  // Still on its way after that, it would be lost: the user is asked.
  inHand = true;
  const asked: string[] = [];
  let yes = false;
  const ask = async (without: string) => {
    asked.push(without);
    return yes;
  };
  const other = await load();
  other.carryOverAndRestart(true, ask);
  await seconds(4);
  assert.deepEqual(asked, []);
  await seconds(2);
  assert.deepEqual([asked, restarts.length], [['messages'], before + 1]);
  assert.equal(other.reloadStage(), false);
  yes = true;
  other.carryOverAndRestart(true, ask);
  await seconds(6);
  assert.deepEqual([asked, restarts.length], [['messages', 'messages'], before + 2]);

  // What was stored for a restart that is not wanted after all goes again.
  const waiting = room('ferry');
  store.set(handedTo(waiting), [picture('stays.png')]);
  yes = false;
  const third = await load();
  third.carryOverAndRestart(true, ask);
  await seconds(10);
  assert.equal(third.reloadStage(), false);
  assert.deepEqual(named(store.get(handedTo(waiting))), ['stays.png']);
  await seconds(4);
  assert.equal(await stored(), 0);
  store.set(handedTo(waiting), []);
  yes = true;

  // A file a message box still reads is nowhere to be kept from yet.
  asked.length = 0;
  let read: () => void = () => undefined;
  readingFiles(
    new Promise<void>((resolve) => {
      read = resolve;
    })
  );
  // Else what comes after a failure here would wait for it for ever.
  t.after(() => read());
  (await load()).carryOverAndRestart(true, ask);
  await seconds(6);
  inHand = false;
  (await load()).carryOverAndRestart(true, ask);
  await seconds(6);
  assert.deepEqual([asked, restarts.length], [['both', 'files'], before + 4]);
  (await load()).carryOverAndRestart(true, never);
  await seconds(4);
  assert.equal(restarts.length, before + 4);
  read();
  await seconds(1);
  assert.equal(restarts.length, before + 5);
});

test('a restart that did not happen can be asked for again', async (t) => {
  const waiting = room('weir');
  store.set(handedTo(waiting), [picture('still.png')]);
  const page = await load();
  const never = () => assert.fail('the files can be kept');
  const before = restarts.length;
  await page.carryOverAndRestart(true, never);
  assert.equal(await stored(), 1);
  // Pressed again meanwhile, it does nothing.
  await page.carryOverAndRestart(true, never);
  assert.equal(restarts.length, before + 1);
  // The app took the word and is still there long after.
  later[later.length - 1]();
  await emptied();
  assert.deepEqual([page.reloadStage(), held.size], [false, 0]);
  await page.carryOverAndRestart(true, never);
  assert.equal(restarts.length, before + 2);
  later[later.length - 1]();
  await emptied();

  // Something on the way failed.
  const leave = followSendsInHand(() => true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = page.carryOverAndRestart(true, () => Promise.reject(new Error('no question')));
  t.mock.timers.tick(5_000);
  t.mock.timers.reset();
  await failed;
  leave();
  assert.deepEqual(
    [page.reloadStage(), page.goesAsAgreed(), restarts.length],
    [false, false, before + 2]
  );
  store.set(handedTo(waiting), []);
});

/** What is stored gets another key. */
const underKey = (key: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const opened = indexedDB.open('dirac-update-carry', 1);
    opened.onerror = () => reject(opened.error);
    opened.onsuccess = () => {
      const files = opened.result.transaction('files', 'readwrite').objectStore('files');
      const all = files.getAll();
      all.onsuccess = () => {
        files.clear();
        files.put(all.result[0], key);
      };
      files.transaction.oncomplete = () => {
        opened.result.close();
        resolve();
      };
    };
  });

test('a file is read whole before it is deleted from the storage', async (t) => {
  const waiting = room('dune');
  const bytes = new Uint8Array(20 * 1024 * 1024).map((_, at) => at % 251);
  store.set(handedTo(waiting), [new File([bytes], 'long.bin', { type: 'x/y' })]);
  // A stored file can be read for sure only while its record is there.
  const there: number[] = [];
  const { arrayBuffer } = Blob.prototype;
  const read = t.mock.method(Blob.prototype, 'arrayBuffer', async function copy(this: Blob) {
    there.push(await stored());
    return arrayBuffer.call(this);
  });
  await (await load()).carryOverAndReload();
  // The question before a restart was open for long: what is stored is older than its carry.
  const old = `${Date.now() - 6 * 60_000}-old`;
  await underKey(old);
  held.set(
    'dirac.updateCarry',
    JSON.stringify({ ...JSON.parse(held.get('dirac.updateCarry') ?? ''), files: old })
  );
  await nextPage();
  while (!store.get(handedTo(waiting)).length) {
    // eslint-disable-next-line no-await-in-loop
    await settled();
  }
  await settled();
  read.mock.restore();
  // Three reads for what proves it whole, before it is stored; then its three parts.
  assert.deepEqual(there.slice(0, 6), [0, 0, 0, 1, 1, 1]);
  const [back] = store.get(handedTo(waiting));
  assert.deepEqual([back.name, back.type, back.size], ['long.bin', 'x/y', bytes.length]);
  assert.deepEqual(Buffer.compare(Buffer.from(await back.arrayBuffer()), Buffer.from(bytes)), 0);
  await emptied();
  store.set(handedTo(waiting), []);
});

/** Something else happens to what is stored before the next page starts. */
const change = (how: (files: { file: File; proof?: unknown }[]) => unknown) => (): Promise<void> =>
  new Promise((resolve, reject) => {
    const opened = indexedDB.open('dirac-update-carry', 1);
    opened.onerror = () => reject(opened.error);
    opened.onsuccess = () => {
      const files = opened.result.transaction('files', 'readwrite').objectStore('files');
      files.openCursor().onsuccess = ({ target }) => {
        const cursor = (target as IDBRequest<IDBCursorWithValue | null>).result;
        cursor?.update(how(cursor.value));
      };
      files.transaction.oncomplete = () => {
        opened.result.close();
        resolve();
      };
    };
  });

test('a file that does not come back whole is named, and never attached', async () => {
  const board = room('reef');
  const waiting = room('cape');
  // One is empty now, one was cut, and one has as many bytes as before, but not its own.
  const broken = (file: File) => {
    if (file.name === 'gone.png') return new File([], file.name);
    if (file.name === 'cut.png') return new File([file.slice(0, -1)], file.name);
    return new File([new Uint8Array(file.size)], file.name);
  };
  const breakThem = change((files) =>
    files.map((each) =>
      /whole|there/.test(each.file.name) ? each : { ...each, file: broken(each.file) }
    )
  );
  store.set(roomIdToUploadItemsAtomFamily(board), {
    type: 'PUT',
    item: ['gone.png', 'cut.png', 'whole.png'].map((name) => staged(picture(name))),
  });
  store.set(handedTo(waiting), [picture('gone-too.png'), picture('there.png')]);
  await (await load()).carryOverAndReload();
  await breakThem();
  let page = await nextPage();
  await settled();
  assert.deepEqual(named(store.get(handedTo(waiting))), ['there.png']);
  const seen = async (key: string) =>
    (await page.takeCarriedFiles(key, () => false)).map(({ file, lost }) => [file.name, !!lost]);
  assert.deepEqual(await seen(waiting), [['gone-too.png', true]]);
  // It is still said if another update comes before its room is opened.
  page = await update(page);
  assert.deepEqual(await seen(board), [
    ['gone.png', true],
    ['cut.png', true],
    ['whole.png', false],
  ]);
  store.set(handedTo(waiting), []);

  // Kept by a version that did not write the size down.
  store.set(handedTo(waiting), [picture('older.png')]);
  await (await load()).carryOverAndReload();
  await change((files) => files.map((each) => ({ ...each, proof: undefined })))();
  await nextPage();
  await settled();
  assert.deepEqual(named(store.get(handedTo(waiting))), ['older.png']);
  store.set(handedTo(waiting), []);
});

test('a shared file whose copy the app no longer has to its end is named', async (t) => {
  const waiting = room('islet');
  const copy = (id: string, size: number) =>
    new HostFile(id, `http://gone.localhost/share/${id}`, `${id}.mp4`, 'video/mp4', size);
  store.set(handedTo(waiting), [
    copy('whole', 900),
    copy('cut', 901),
    copy('none', 5),
    copy('late', 6),
  ]);
  const asked: string[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string, { headers }: { headers: { Range: string } }) => {
      const id = url.slice(url.lastIndexOf('/') + 1);
      asked.push(`${id} ${headers.Range}`);
      if (id === 'late') throw new TypeError('Failed to fetch');
      return { status: id === 'whole' ? 206 : (id === 'cut' && 416) || 404 };
    }
  );
  const page = await restart(await load());
  await settled();
  assert.deepEqual(asked, [
    'whole bytes=899-899',
    'cut bytes=900-900',
    'none bytes=4-4',
    'late bytes=5-5',
  ]);
  assert.deepEqual(named(store.get(handedTo(waiting))), ['whole.mp4', 'late.mp4']);
  assert.deepEqual(
    (await page.takeCarriedFiles(waiting, () => false)).map(({ file, lost }) => [file.name, lost]),
    [
      ['cut.mp4', true],
      ['none.mp4', true],
    ]
  );
  store.set(handedTo(waiting), []);
});

test('a place whose files are still copied waits for them, and no other', async (t) => {
  const board = room('marsh');
  store.set(roomIdToUploadItemsAtomFamily(board), {
    type: 'PUT',
    item: [staged(picture('slow.png'))],
  });
  await (await load()).carryOverAndReload();
  const { arrayBuffer } = Blob.prototype;
  let go: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => {
    go = resolve;
  });
  t.mock.method(Blob.prototype, 'arrayBuffer', async function copy(this: Blob) {
    await hold;
    return arrayBuffer.call(this);
  });
  const page = await nextPage();
  let came: { file: File }[] | undefined;
  page
    .takeCarriedFiles(board, () => false)
    .then((files) => {
      came = files;
    });
  await pause();
  assert.deepEqual([came, anyFilesBeingRead(), await stored()], [undefined, true, 1]);
  assert.deepEqual([page.filesComeBack(board), page.filesComeBack(room('heath'))], [true, false]);
  go();
  await settled();
  assert.deepEqual(
    [named((came ?? []).map(({ file }) => file)), anyFilesBeingRead()],
    [['slow.png'], false]
  );
  assert.equal(page.filesComeBack(board), false);
  await emptied();
});

test('files the storage does not give back are named, and nothing waits for ever', async (t) => {
  const board = room('delta');
  const silent = async (how: () => void) => {
    store.set(roomIdToUploadItemsAtomFamily(board), {
      type: 'PUT',
      item: [staged(picture('mute.png'))],
    });
    await (await load()).carryOverAndReload();
    how();
    return nextPage();
  };
  const lost = async (page: UpdateCarry) => {
    const files = await page.takeCarriedFiles(board, () => false);
    assert.equal(page.filesComeBack(board), false);
    return files.map(({ file, lost: gone }) => [file.name, gone]);
  };

  // It never answers.
  const page = await silent(() => {
    t.mock.method(indexedDB, 'open', () => ({}));
    t.mock.timers.enable({ apis: ['setTimeout'] });
  });
  assert.deepEqual([page.filesComeBack(board), page.filesComeBack(room('fen'))], [true, false]);
  const said = lost(page);
  t.mock.timers.tick(15_000);
  assert.deepEqual(await said, [['mute.png', true]]);
  t.mock.timers.reset();
  t.mock.restoreAll();

  // It has them no more.
  const other = await silent(() => {
    const carry = JSON.parse(held.get('dirac.updateCarry') ?? '');
    held.set('dirac.updateCarry', JSON.stringify({ ...carry, files: `${Date.now()}-none` }));
  });
  assert.deepEqual(await lost(other), [['mute.png', true]]);

  // A carry of an older version names none, and nothing waits for it.
  const older = await silent(() => {
    const carry = JSON.parse(held.get('dirac.updateCarry') ?? '');
    held.set('dirac.updateCarry', JSON.stringify({ ...carry, filesOf: undefined }));
  });
  assert.equal(older.filesComeBack(board), false);
  assert.deepEqual(await lost(older), [['mute.png', undefined]]);
});
