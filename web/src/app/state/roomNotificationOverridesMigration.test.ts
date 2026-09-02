import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';

// The one-time migration out of the shared `settings` blob, in its own file:
// `settings.ts` snapshots the legacy map at import and the migration claims it,
// so a process only ever gets to run the migration once. The ordering hazard
// (a settings write erasing the field before the atom is built) therefore has
// its own file, as does the precedence of an existing per-account key over an
// unclaimed legacy map, and everything that does not depend on the snapshot —
// including the container-level rejection of a `roomOverrides` that is an
// array, a string or null — lives in `roomNotificationOverrides.test.ts`.
//
// Stubs as in `settings.test.ts`; they have to be installed before the module
// tree is evaluated, and the legacy blob has to be in storage before that too,
// which is why every test seeds it before the dynamic import.
const store = new Map<string, string>();
const globals = globalThis as unknown as Record<string, unknown>;
globals.localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => {
    store.set(key, value);
  },
  removeItem: (key: string) => {
    store.delete(key);
  },
};
globals.window = {
  navigator: { userAgent: 'node' },
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
};

const loadModule = () => import('./roomNotificationOverrides');

const USER_ID = '@alice:example.org';
const OTHER_USER_ID = '@bob:example.org';
const key = (userId: string) => `roomNotificationOverrides${userId}`;

const LEGACY_ROOM_OVERRIDES = {
  '!muted:example.org': { muted: true },
  '!quiet:example.org': { regularMessages: 'ignore', suppressAtRoom: true },
  // Garbage an older build could not have written, but a hand edit or a
  // truncated write could: it must not travel into the per-account atom.
  '!broken:example.org': null,
  '!future:example.org': { regularMessages: 'notify_screaming' },
};

const MIGRATED_OVERRIDES = {
  '!muted:example.org': { muted: true },
  '!quiet:example.org': { regularMessages: 'ignore', suppressAtRoom: true },
};

const seedLegacyBlob = () => {
  store.clear();
  store.set(
    'settings',
    JSON.stringify({
      isMarkdown: true,
      notificationSettings: { keywords: ['hi'], roomOverrides: LEGACY_ROOM_OVERRIDES },
    })
  );
};

const readStored = (storageKey: string): unknown => {
  const raw = store.get(storageKey);
  return raw === undefined ? undefined : JSON.parse(raw);
};

test('seeds the per-account atom from the legacy settings blob, once', async () => {
  seedLegacyBlob();
  const { makeRoomNotificationOverridesAtom } = await loadModule();

  assert.deepEqual(
    createStore().get(makeRoomNotificationOverridesAtom(USER_ID)),
    MIGRATED_OVERRIDES
  );
  assert.deepEqual(readStored(key(USER_ID)), MIGRATED_OVERRIDES);

  // The legacy field is taken away, not copied: the blob is shared by every
  // account on the device, so the next login must not inherit these rooms.
  assert.deepEqual(readStored('settings'), {
    isMarkdown: true,
    notificationSettings: { keywords: ['hi'] },
  });
  assert.deepEqual(createStore().get(makeRoomNotificationOverridesAtom(OTHER_USER_ID)), {});
  assert.equal(store.has(key(OTHER_USER_ID)), false);
});
