import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';

// The per-account key beats an *available* legacy map — its own file because
// `settings.ts` snapshots that map at import and the first migration claims it,
// so proving precedence needs a process where the snapshot is still there. Both
// sides are therefore in storage before the dynamic import below. See
// `roomNotificationOverridesMigration.test.ts` for the migration itself.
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

const USER_ID = '@alice:example.org';
const LEGACY_ROOM_OVERRIDES = { '!legacy:example.org': { regularMessages: 'ignore' } };
const STORED_OVERRIDES = { '!kept:example.org': { muted: true } };

test('ignores an available legacy blob once the per-account key exists', async () => {
  store.clear();
  store.set(
    'settings',
    JSON.stringify({ notificationSettings: { keywords: [], roomOverrides: LEGACY_ROOM_OVERRIDES } })
  );
  store.set(`roomNotificationOverrides${USER_ID}`, JSON.stringify(STORED_OVERRIDES));

  const { makeRoomNotificationOverridesAtom } = await import('./roomNotificationOverrides');

  assert.deepEqual(createStore().get(makeRoomNotificationOverridesAtom(USER_ID)), STORED_OVERRIDES);
  // Nothing was claimed, so nothing is taken away either.
  const blob = JSON.parse(store.get('settings') ?? '{}') as {
    notificationSettings: { roomOverrides: unknown };
  };
  assert.deepEqual(blob.notificationSettings.roomOverrides, LEGACY_ROOM_OVERRIDES);
});
