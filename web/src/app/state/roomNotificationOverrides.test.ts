import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import type { RoomNotificationOverrides } from '../notifications/types';

// Same stubbing as `settings.test.ts`: this module pulls in `settings.ts`,
// which reads `localStorage` and samples the user agent at import time. The
// atom itself only touches storage when it is built, so the stubs have to be
// in place before the module tree is pulled in.
//
// Storage here never holds a legacy `notificationSettings.roomOverrides`, so
// the migration is a no-op throughout this file — it has its own file
// (`roomNotificationOverridesMigration.test.ts`), because the legacy map is
// snapshotted at import and one process can only have one such snapshot.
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

// Imported dynamically (as in `settings.test.ts`) so the stubs above are in
// place before the module tree is evaluated.
const loadModule = () => import('./roomNotificationOverrides');

const USER_ID = '@alice:example.org';
const key = (userId: string) => `roomNotificationOverrides${userId}`;

const seedStorage = (perAccount?: unknown) => {
  store.clear();
  if (perAccount !== undefined) store.set(key(USER_ID), JSON.stringify(perAccount));
};

const readStored = (storageKey: string): unknown => {
  const raw = store.get(storageKey);
  return raw === undefined ? undefined : JSON.parse(raw);
};

test('starts empty when there is nothing stored', async () => {
  const { makeRoomNotificationOverridesAtom } = await loadModule();
  seedStorage();

  assert.deepEqual(createStore().get(makeRoomNotificationOverridesAtom(USER_ID)), {});
  assert.equal(store.has(key(USER_ID)), false);
});

test('drops garbage stored under the per-account key', async () => {
  const { makeRoomNotificationOverridesAtom } = await loadModule();

  ['not an object', 42, null, [], [{ muted: true }]].forEach((stored) => {
    seedStorage(stored);
    assert.deepEqual(createStore().get(makeRoomNotificationOverridesAtom(USER_ID)), {});
  });

  // Unparseable storage is not JSON at all, so it never reaches the sanitizer.
  store.clear();
  store.set(key(USER_ID), '{oops');
  assert.deepEqual(createStore().get(makeRoomNotificationOverridesAtom(USER_ID)), {});
});

test('narrows stored entries to the four known controls', async () => {
  const { makeRoomNotificationOverridesAtom } = await loadModule();
  seedStorage({
    // A room whose value is not an object at all would otherwise reach the
    // policy resolver — and the atom's own equality check — as null.
    '!broken:example.org': null,
    '!level:example.org': { regularMessages: 'notify_screaming', muted: true },
    '!extra:example.org': { specialMessages: 'show_ping', shoutAtMe: true },
    // Every control back at its default is stored as the room being absent.
    '!default:example.org': { suppressAtRoom: false, muted: false },
  });

  assert.deepEqual(createStore().get(makeRoomNotificationOverridesAtom(USER_ID)), {
    '!level:example.org': { muted: true },
    '!extra:example.org': { specialMessages: 'show_ping' },
  });
});

test('sanitizeRoomNotificationOverrides rejects anything that is not a map of overrides', async () => {
  const { sanitizeRoomNotificationOverrides } = await loadModule();

  assert.deepEqual(sanitizeRoomNotificationOverrides(undefined), {});
  assert.deepEqual(sanitizeRoomNotificationOverrides(null), {});
  assert.deepEqual(sanitizeRoomNotificationOverrides('{}'), {});
  assert.deepEqual(sanitizeRoomNotificationOverrides([]), {});
  assert.deepEqual(sanitizeRoomNotificationOverrides({}), {});
  assert.deepEqual(
    sanitizeRoomNotificationOverrides({
      '!room:example.org': {
        regularMessages: 'ignore',
        specialMessages: 'nonsense',
        suppressAtRoom: true,
      },
    }),
    { '!room:example.org': { regularMessages: 'ignore', suppressAtRoom: true } }
  );
});

test('UPDATE writes through to storage and drops an all-default room', async () => {
  const { makeRoomNotificationOverridesAtom } = await loadModule();
  seedStorage();
  const overridesAtom = makeRoomNotificationOverridesAtom(USER_ID);
  const jotaiStore = createStore();

  jotaiStore.set(overridesAtom, {
    type: 'UPDATE',
    roomId: '!room:example.org',
    updater: (current) => ({ ...current, muted: true }),
  });
  assert.deepEqual(jotaiStore.get(overridesAtom), { '!room:example.org': { muted: true } });
  assert.deepEqual(readStored(key(USER_ID)), { '!room:example.org': { muted: true } });

  jotaiStore.set(overridesAtom, {
    type: 'UPDATE',
    roomId: '!room:example.org',
    updater: (current) => ({ ...current, muted: undefined }),
  });
  assert.deepEqual(jotaiStore.get(overridesAtom), {});
  assert.deepEqual(readStored(key(USER_ID)), {});
});

test('UPDATE keeps the map referentially stable when nothing changes', async () => {
  const { makeRoomNotificationOverridesAtom } = await loadModule();
  seedStorage();
  const overridesAtom = makeRoomNotificationOverridesAtom(USER_ID);
  const jotaiStore = createStore();
  const before = jotaiStore.get(overridesAtom);

  // Picking "Default" on a room that never had an override at all.
  jotaiStore.set(overridesAtom, {
    type: 'UPDATE',
    roomId: '!room:example.org',
    updater: (current) => ({ ...current, regularMessages: undefined }),
  });
  assert.equal(jotaiStore.get(overridesAtom), before);
  assert.equal(store.has(key(USER_ID)), false);

  jotaiStore.set(overridesAtom, {
    type: 'UPDATE',
    roomId: '!room:example.org',
    updater: () => ({ muted: true }),
  });
  const muted = jotaiStore.get(overridesAtom);
  jotaiStore.set(overridesAtom, {
    type: 'UPDATE',
    roomId: '!room:example.org',
    updater: () => ({ muted: true }),
  });
  assert.equal(jotaiStore.get(overridesAtom), muted);
});

test('SET_SYNCED replaces the whole map but no-ops on an equal one', async () => {
  const { makeRoomNotificationOverridesAtom } = await loadModule();
  seedStorage({ '!room:example.org': { muted: true } });
  const overridesAtom = makeRoomNotificationOverridesAtom(USER_ID);
  const jotaiStore = createStore();
  const before = jotaiStore.get(overridesAtom);

  // Object identity differs, the picture does not.
  jotaiStore.set(overridesAtom, {
    type: 'SET_SYNCED',
    overrides: { '!room:example.org': { muted: true } },
  });
  assert.equal(jotaiStore.get(overridesAtom), before);

  const next: RoomNotificationOverrides = {
    '!other:example.org': { regularMessages: 'notify_loud' },
  };
  jotaiStore.set(overridesAtom, { type: 'SET_SYNCED', overrides: next });
  assert.deepEqual(jotaiStore.get(overridesAtom), next);
  assert.deepEqual(readStored(key(USER_ID)), next);

  // A whole-map replace is sanitized too, so an adoption can never plant an
  // entry the policy resolver chokes on.
  jotaiStore.set(overridesAtom, {
    type: 'SET_SYNCED',
    overrides: { '!bad:example.org': null } as unknown as RoomNotificationOverrides,
  });
  assert.deepEqual(jotaiStore.get(overridesAtom), {});
});

test("reads another account's stored overrides without touching storage", async () => {
  const { storedRoomNotificationOverrides } = await loadModule();
  seedStorage({ '!quiet:example.org': { muted: true, bogus: 1 }, '!junk:example.org': 'no' });

  assert.deepEqual(storedRoomNotificationOverrides(USER_ID), {
    '!quiet:example.org': { muted: true },
  });
  assert.deepEqual(storedRoomNotificationOverrides('@bob:example.org'), {});
  assert.equal(store.has(key('@bob:example.org')), false);
});
