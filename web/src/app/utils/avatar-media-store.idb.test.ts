// The saved pictures against fake-indexeddb, in the desktop app whose
// backend keeps what the page keeps: nothing goes to the webview's own
// database, a file in the clear, and what an earlier version saved there goes.
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';

const stored = new Map<string, string>();
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, String(value)),
  removeItem: (key: string) => stored.delete(key),
  clear: () => stored.clear(),
  key: (index: number) => [...stored.keys()][index] ?? null,
  get length() {
    return stored.size;
  },
};
// The desktop app's backend, as `invoke` reaches it: the page's storage,
// empty.
Object.assign(globalThis, {
  window: globalThis,
  localStorage: storage,
  BroadcastChannel: undefined,
  addEventListener: () => undefined,
  __TAURI_INTERNALS__: {
    invoke: async (command: string) => (command.endsWith('|page_storage_load') ? [] : undefined),
  },
});

const databases = async (): Promise<string[]> =>
  (await indexedDB.databases()).flatMap((database) => (database.name ? [database.name] : []));

const gone = async (name: string): Promise<boolean> => {
  for (let i = 0; i < 50; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await databases()).includes(name)) return true;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  return false;
};

test('in the desktop app the pictures stay in memory, and what an earlier version saved goes', async () => {
  const store = await import('./avatar-media-store');
  const packs = await import('./pack-media-store');
  const { installPageStorage, pageKeptByBackend } = await import('../../backend/pageStorage');

  // An earlier version saved a picture in the webview's database.
  const { epoch } = await store.readAvatarMedia('earlier');
  await store.writeAvatarMedia('earlier', new Blob(['an earlier picture']), epoch);
  assert.ok((await store.readAvatarMedia('earlier')).blob, 'saved before the move');
  assert.ok(await packs.putPackMedia('mxc://example.org/emoji', new Blob(['an earlier emoji'])));

  await installPageStorage();
  assert.equal(pageKeptByBackend(), true);
  assert.ok(await gone('dirac-avatar-media'), 'what the earlier version saved goes');
  assert.ok(await gone('dirac-pack-media'), 'the emoji it saved too');

  // From now on nothing is written there, nor read from it.
  const now = await store.readAvatarMedia('picture');
  assert.deepEqual(now, {});
  await store.writeAvatarMedia('picture', new Blob(['a picture']), 0);
  await store.writeAvatarMedia('picture', new Blob(['a picture']), now.epoch);
  assert.deepEqual(await store.readAvatarMedia('picture'), {});
  assert.deepEqual(await store.readAvatarMedia('earlier'), {});
  assert.equal(await store.sweepAvatarMedia(() => false), 0);
  await store.clearAvatarMediaStore();
  assert.equal(await packs.putPackMedia('mxc://example.org/other', new Blob(['an emoji'])), false);
  assert.equal(await packs.getPackMedia('mxc://example.org/emoji'), undefined);
  assert.deepEqual(await databases(), [], 'no database is made again');
});
