import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readAvatarMedia,
  writeAvatarMedia,
  clearAvatarMediaStore,
  AVATAR_ENTRY_BYTES,
  removeAvatarMedia,
} from './avatar-media-store';
import { avatarMxc, avatarSize, avatarSource, localAvatar } from './media/avatarSource';
import type { MediaClient } from './media/mediaClient';
import {
  buildMediaCacheKey,
  clearMediaCache,
  getCachedMedia,
  getMediaCacheStats,
  loadCachedMedia,
} from './media-cache';
import {
  avatarClientScope,
  avatarGeneration,
  avatarSessionActive,
  invalidateAvatarSession,
} from './media/avatarSession';

/** Each file a write was handed: no other file is ever written. */
const handed = new Set<Blob>();
const fileWrites: string[] = [];
const fileIn = (value: unknown): Blob | undefined =>
  value instanceof Blob
    ? value
    : (typeof value === 'object' &&
        value !== null &&
        Object.values(value)
          .map(fileIn)
          .find((blob) => blob)) ||
      undefined;
const watched = (store: string, value: unknown) => {
  const file = fileIn(value);
  if (file && !handed.has(file)) fileWrites.push(store);
};
(['add', 'put'] as const).forEach((how) => {
  const original = IDBObjectStore.prototype[how];
  IDBObjectStore.prototype[how] = function watchedWrite(this: IDBObjectStore, value, key) {
    watched(this.name, value);
    return original.call(this, value, key);
  };
});
const originalUpdate = IDBCursor.prototype.update;
IDBCursor.prototype.update = function watchedUpdate(this: IDBCursor, value) {
  watched('cursor', value);
  return originalUpdate.call(this, value);
};
const write = (key: string, blob: Blob, epoch?: number) => {
  handed.add(blob);
  return writeAvatarMedia(key, blob, epoch);
};
const HOUR = 60 * 60 * 1000;
const at = async <T>(time: number, run: () => Promise<T>): Promise<T> => {
  const { now } = Date;
  Date.now = () => time;
  try {
    return await run();
  } finally {
    Date.now = now;
  }
};

// First, while the database is not there yet.
test('previews a released build stored are read, and touched without being written again', async () => {
  const old = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('dirac-avatar-media', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('media').createIndex('lastUsed', 'lastUsed');
      request.result.createObjectStore('meta');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = old.transaction(['media', 'meta'], 'readwrite');
    tx.objectStore('media').put(
      { blob: new Blob(['released']), bytes: 8, lastUsed: Date.now() - 3 * HOUR },
      'released'
    );
    tx.objectStore('meta').put(4, 'epoch');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  old.close();
  fileWrites.length = 0;
  const read = await readAvatarMedia('released');
  assert.equal(await read.blob?.text(), 'released');
  assert.equal(read.epoch, 4);
  assert.equal(await (await readAvatarMedia('released')).blob?.text(), 'released');
  assert.deepEqual(fileWrites, []);
});

// WebKit cannot read a stored file again, until the browser restarts, once
// the record holding it was rewritten.
test('a stored preview is never written again, and its use still counts for eviction', async () => {
  await clearAvatarMediaStore();
  fileWrites.length = 0;
  const now = Date.now();
  const blob = () => new Blob([new Uint8Array(AVATAR_ENTRY_BYTES)]);
  const { epoch } = await readAvatarMedia('touched');
  await at(now - 3 * HOUR, () => write('touched', blob(), epoch));
  await at(now - 2 * HOUR, async () => {
    for (let i = 0; i < 15; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await write(`untouched-${i}`, blob(), epoch);
    }
  });
  // Used now: this is what a released build wrote over the file.
  await at(now, () => readAvatarMedia('touched'));
  // One over the budget: the least recently used goes, not the touched one.
  await at(now, () => write('new', blob(), epoch));
  assert.ok((await readAvatarMedia('touched')).blob);
  assert.equal((await readAvatarMedia('untouched-0')).blob, undefined);
  assert.ok((await readAvatarMedia('untouched-1')).blob);
  assert.deepEqual(fileWrites, []);
});

test('avatar variants normalize legacy/authenticated URLs and measured DPR sizes', () => {
  const mx: any = { getHomeserverUrl: () => 'https://matrix.test' };
  assert.equal(
    avatarMxc(
      mx,
      'https://matrix.test/_matrix/client/v1/media/thumbnail/server/id?width=100&_dirac_avatar_retry=1'
    ),
    'mxc://server/id'
  );
  assert.equal(
    avatarMxc(mx, 'https://matrix.test/_matrix/media/v3/download/server/id/file.png'),
    'mxc://server/id'
  );
  assert.equal(
    avatarMxc(mx, 'https://attacker.test/_matrix/client/v1/media/download/server/id'),
    undefined
  );
  assert.equal(avatarMxc(mx, 'blob:https://matrix.test/id'), undefined);
  assert.equal(localAvatar('blob:https://matrix.test/id'), 'blob:https://matrix.test/id');
  [
    undefined,
    'https://elsewhere.test/avatar.png',
    '//elsewhere.test/avatar.png',
    '/avatar.png',
    'data:image/png;base64,AAAA',
  ].forEach((source) => {
    assert.equal(avatarMxc(mx, source), undefined);
    assert.equal(localAvatar(source), undefined);
  });
  assert.deepEqual(
    [avatarSize(32, 1), avatarSize(48, 2), avatarSize(100, 2), avatarSize(128, 3)],
    [64, 128, 256, 256]
  );
  assert.throws(
    () =>
      avatarSource(
        { ...mx, mxcUrlToHttp: () => 'https://attacker.test/private' },
        'mxc://a/b',
        64,
        true,
        true
      ),
    /Untrusted/
  );
});

test('a banner is asked for whole, and its file by its address alone', () => {
  const asked: unknown[] = [];
  const server = 'https://matrix.example';
  const from = {
    getHomeserverUrl: () => server,
    getUserId: () => '@a:a.example',
    mxcUrlToHttp: (...args: unknown[]) => {
      asked.push(args.slice(1, 4));
      return `${server}/_matrix/client/v1/media/thumbnail/a.example/b?width=${args[1]}&method=${args[3]}`;
    },
  } as unknown as MediaClient;
  const moving = avatarSource(from, 'mxc://a.example/b', 0, true, true, false, true);
  assert.equal(new URL(moving).searchParams.get('animated'), 'true');
  const file = avatarSource(from, 'mxc://a.example/b', 0, true, true, true, true);
  assert.equal(new URL(file).searchParams.get('animated'), null);
  assert.deepEqual(asked, [
    [800, 600, 'scale'],
    [undefined, undefined, undefined],
  ]);
});

test('memory pools isolate avatar budgets and include avatar cross-pool reads', async () => {
  clearMediaCache();
  const blob = new Blob(['avatar']);
  const key = buildMediaCacheKey({ url: 'same', scope: 'account-a' });
  await loadCachedMedia('avatar', key, async () => blob);
  assert.equal(getCachedMedia('full', key), blob);
  assert.equal(
    getCachedMedia('avatar', buildMediaCacheKey({ url: 'same', scope: 'account-b' })),
    undefined
  );
  await loadCachedMedia('full', 'photo', async () => new Blob(['photo']));
  assert.equal(getMediaCacheStats('avatar').entries, 1);
  clearMediaCache();
  assert.equal(getMediaCacheStats('avatar').entries, 0);
});

test('persistent previews round-trip, reject oversize and reject writes begun before clear', async () => {
  await clearAvatarMediaStore();
  const { epoch } = await readAvatarMedia('a');
  await writeAvatarMedia('a', new Blob(['old']), epoch);
  assert.equal(await (await readAvatarMedia('a')).blob?.text(), 'old');
  await writeAvatarMedia('oversize', new Blob([new Uint8Array(AVATAR_ENTRY_BYTES + 1)]), epoch);
  assert.equal((await readAvatarMedia('oversize')).blob, undefined);
  await clearAvatarMediaStore();
  await writeAvatarMedia('late', new Blob(['stale']), epoch);
  assert.equal((await readAvatarMedia('a')).blob, undefined);
  assert.equal((await readAvatarMedia('late')).blob, undefined);
  const current = await readAvatarMedia('new');
  await writeAvatarMedia('new', new Blob(['fresh']), current.epoch);
  await removeAvatarMedia('new');
  assert.equal((await readAvatarMedia('new')).blob, undefined);
});

test('concurrent persistent writes honor one total budget across transactions', async () => {
  await clearAvatarMediaStore();
  const { epoch } = await readAvatarMedia('start');
  const blob = new Blob([new Uint8Array(AVATAR_ENTRY_BYTES)]);
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => writeAvatarMedia(`budget-${i}`, blob, epoch))
  );
  const entries = await Promise.all(
    Array.from({ length: 20 }, (_, i) => readAvatarMedia(`budget-${i}`))
  );
  assert.equal(entries.filter((entry) => entry.blob).length, 16);
  assert.equal(entries[0].blob, undefined);
  assert.ok(entries[19].blob);
});

test('client identity and clear generation reject old callers', () => {
  const a: any = { getHomeserverUrl: () => 'https://matrix.test', getUserId: () => '@a:test' };
  const b: any = { ...a };
  assert.notEqual(avatarClientScope(a), avatarClientScope(b));
  const before = avatarGeneration();
  invalidateAvatarSession(a);
  assert.equal(avatarSessionActive(a, before), false);
  assert.equal(avatarSessionActive(a, avatarGeneration()), false);
  assert.equal(avatarSessionActive(b, avatarGeneration()), true);
});

test('a saved picture that stands in line for the store is waited for', async (t) => {
  // Each read takes longer than the one before, and all together longer than one may.
  const { transaction } = IDBDatabase.prototype;
  let reads = 0;
  IDBDatabase.prototype.transaction = function slow(this: IDBDatabase, ...given) {
    const tx = transaction.apply(this, given);
    if (![given[0]].flat().includes('used') || given[1] !== 'readwrite') return tx;
    reads += 1;
    const turn = reads;
    Object.defineProperty(tx, 'oncomplete', {
      set: (done: () => void) => {
        tx.addEventListener('complete', () => setTimeout(done, turn * 1_200));
      },
    });
    return tx;
  };
  t.after(() => {
    IDBDatabase.prototype.transaction = transaction;
  });
  const answers = await Promise.all(['a', 'b', 'c', 'd'].map((key) => readAvatarMedia(key)));
  assert.deepEqual(
    answers.map(({ epoch }) => typeof epoch),
    ['number', 'number', 'number', 'number'],
    'every one was answered by the store'
  );
});
