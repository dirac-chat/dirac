import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, type WritableAtom } from 'jotai';

// What the app keeps in the browser's storage, as the versions before this
// one wrote it, text for text: each value must be read as it was meant, and
// written so that a tab still running the version before reads it too.
const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, String(value)),
    removeItem: (key: string) => stored.delete(key),
  },
});
// The volume is read as its module loads.
stored.set('videoVolume', '{"volume":0.35,"muted":true}');

const modules = (async () => ({
  ...(await import('./callPreferences')),
  ...(await import('./closedLobbyCategories')),
  ...(await import('./closedNavCategories')),
  ...(await import('./hiddenMedia')),
  ...(await import('./navToActivePath')),
  ...(await import('./openedSidebarFolder')),
  ...(await import('./roomNotificationOverrides')),
  ...(await import('./spaceRooms')),
  ...(await import('./videoVolume')),
}))();

const USER = '@riley:example.org';

beforeEach(async () => {
  await modules;
  stored.clear();
});

/** The value a start of the app reads for `text` stored under `key`. */
const read = <T>(
  make: (userId: string) => WritableAtom<T, never[], unknown>,
  key: string,
  text?: string
): T => {
  if (text !== undefined) stored.set(`${key}${USER}`, text);
  return createStore().get(make(USER));
};

test('the sets kept as lists are read from the lists', async () => {
  const {
    makeClosedLobbyCategoriesAtom,
    makeHiddenMediaAtom,
    makeOpenedSidebarFolderAtom,
    makeSpaceRoomsAtom,
  } = await modules;
  const sets = [
    ['closedLobbyCategories', makeClosedLobbyCategoriesAtom, '["!s:x|!t:x","!s:x|!s:x"]'],
    ['openedSidebarFolder', makeOpenedSidebarFolderAtom, '["folder-1","folder-2"]'],
    ['hiddenMedia', makeHiddenMediaAtom, '["media:mxc://x/a","user:@b:x","room:!c:x"]'],
    ['spaceRooms', makeSpaceRoomsAtom, '["!s:x","!t:x"]'],
  ] as const;
  sets.forEach(([key, make, text]) => {
    const value = read<Set<string>>(make, key, text);
    assert.deepEqual([...value], JSON.parse(text), key);
    assert.equal(stored.get(`${key}${USER}`), text, `${key} is not written by reading it`);
    // Nothing stored, text cut short, and what a write of nothing once left.
    ['', '["a"', 'undefined', 'null', '[]'].forEach((empty) => {
      assert.deepEqual(read<Set<string>>(make, key, empty), new Set(), `${key}: ${empty}`);
    });
    stored.clear();
    assert.deepEqual(read<Set<string>>(make, key), new Set(), `${key} was never stored`);
  });
});

test('a set is written as a list again, under the key of its account', async () => {
  const {
    makeClosedLobbyCategoriesAtom,
    makeClosedNavCategoriesAtom,
    makeHiddenMediaAtom,
    makeOpenedSidebarFolderAtom,
    makeSpaceRoomsAtom,
  } = await modules;
  const store = createStore();
  store.set(makeClosedLobbyCategoriesAtom(USER), { type: 'PUT', categoryId: '!s:x|!t:x' });
  store.set(makeOpenedSidebarFolderAtom(USER), { type: 'PUT', id: 'folder-1' });
  store.set(makeHiddenMediaAtom(USER), { type: 'HIDE', key: 'user:@b:x' });
  store.set(makeSpaceRoomsAtom(USER), { type: 'PUT', roomIds: ['!s:x', '!t:x'] });
  store.set(makeClosedNavCategoriesAtom(USER), { type: 'PUT', categoryId: 'home|room' });
  assert.deepEqual(Object.fromEntries(stored), {
    [`closedLobbyCategories${USER}`]: '["!s:x|!t:x"]',
    [`openedSidebarFolder${USER}`]: '["folder-1"]',
    [`hiddenMedia${USER}`]: '["user:@b:x"]',
    [`spaceRooms${USER}`]: '["!s:x","!t:x"]',
    [`closedNavCategories${USER}`]: '["home|room"]',
    [`closedNavCategoriesMerged${USER}`]: 'true',
  });
});

test('the last entry taken out leaves an empty list, not the one before', async () => {
  const { makeOpenedSidebarFolderAtom } = await modules;
  stored.set(`openedSidebarFolder${USER}`, '["folder-1"]');
  createStore().set(makeOpenedSidebarFolderAtom(USER), { type: 'DELETE', id: 'folder-1' });
  assert.equal(stored.get(`openedSidebarFolder${USER}`), '[]');
});

test("another account's stored values are read without its client", async () => {
  const {
    storedHiddenMedia,
    readOpenedSidebarFolders,
    writeOpenedSidebarFolders,
    storedRoomNotificationOverrides,
  } = await modules;
  stored.set(`openedSidebarFolder${USER}`, '["folder-1"]');
  stored.set(`hiddenMedia${USER}`, '["user:@b:x"]');
  stored.set(`roomNotificationOverrides${USER}`, '{"!a:x":{"muted":true}}');
  assert.deepEqual(readOpenedSidebarFolders(USER), new Set(['folder-1']));
  assert.deepEqual(storedHiddenMedia(USER), new Set(['user:@b:x']));
  assert.deepEqual(storedRoomNotificationOverrides(USER), { '!a:x': { muted: true } });
  // An older user ID that ends as this one does is another account.
  assert.deepEqual(readOpenedSidebarFolders('@other@riley:example.org'), new Set());
  writeOpenedSidebarFolders(USER, new Set(['folder-2', 'folder-1']));
  assert.equal(stored.get(`openedSidebarFolder${USER}`), '["folder-2","folder-1"]');
});

test('the call preferences are read as stored, and default to sound with no video', async () => {
  const { makeCallPreferencesAtom } = await modules;
  assert.deepEqual(read(makeCallPreferencesAtom, 'callPreferences'), {
    microphone: true,
    video: false,
    sound: true,
  });
  const text = '{"microphone":false,"video":true,"sound":false}';
  assert.deepEqual(read(makeCallPreferencesAtom, 'callPreferences', text), JSON.parse(text));
  assert.equal(read(makeCallPreferencesAtom, 'callPreferences', '{"micro').microphone, true);
  createStore().set(makeCallPreferencesAtom(USER), {
    microphone: true,
    video: true,
    sound: false,
  });
  assert.equal(
    stored.get(`callPreferences${USER}`),
    '{"microphone":true,"video":true,"sound":false}'
  );
});

test('the last place of each space is read from an object of addresses', async () => {
  const { makeNavToActivePathAtom, readNavToActivePath } = await modules;
  const path = { pathname: '/!s:x/!a:x', search: '', hash: '' };
  const text = JSON.stringify({ '!s:x': path });
  assert.deepEqual(read(makeNavToActivePathAtom, 'navToActivePath', text).get('!s:x'), path);
  assert.deepEqual(readNavToActivePath(USER, '!s:x'), path);
  ['', 'null', 'undefined', '{}', '{"!s:x"'].forEach((empty) => {
    assert.equal(read(makeNavToActivePathAtom, 'navToActivePath', empty).size, 0, empty);
  });
  stored.clear();
  createStore().set(makeNavToActivePathAtom(USER), { type: 'PUT', navId: '!s:x', path });
  assert.equal(stored.get(`navToActivePath${USER}`), text);
});

test("the rooms' notification settings are read from an object by room", async () => {
  const { makeRoomNotificationOverridesAtom } = await modules;
  const text = '{"!a:x":{"regularMessages":"ignore"},"!b:x":{"muted":true}}';
  const key = 'roomNotificationOverrides';
  assert.deepEqual(read(makeRoomNotificationOverridesAtom, key, text), JSON.parse(text));
  ['', 'null', 'undefined', '[]', '{"!a:x"'].forEach((empty) => {
    assert.deepEqual(read(makeRoomNotificationOverridesAtom, key, empty), {}, empty);
  });
});

test('the volume of videos is the one stored before the app started', async () => {
  const { videoVolumeAtom } = await modules;
  const store = createStore();
  assert.deepEqual(store.get(videoVolumeAtom), { volume: 0.35, muted: true });
  store.set(videoVolumeAtom, { volume: 1, muted: false });
  assert.equal(stored.get('videoVolume'), '{"volume":1,"muted":false}');
});
