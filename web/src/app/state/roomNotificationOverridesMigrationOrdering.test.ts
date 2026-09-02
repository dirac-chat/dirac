import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';

// The ordering half of the migration, in its own process: nothing sequences
// `setSettings` after `makeRoomNotificationOverridesAtom`, so the first settings
// write of the session — opening Settings and flipping any switch — rewrites the
// blob from a `Settings` value that no longer carries `roomOverrides` and erases
// the legacy copy from storage. The migration reads a snapshot taken at import
// instead, and that is what this file pins down. See
// `roomNotificationOverridesMigration.test.ts` for the rest.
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
const OVERRIDES = { '!muted:example.org': { muted: true } };

test('seeds even when a settings write has already erased the legacy field', async () => {
  store.clear();
  store.set(
    'settings',
    JSON.stringify({ notificationSettings: { keywords: [], roomOverrides: OVERRIDES } })
  );

  const { makeRoomNotificationOverridesAtom } = await import('./roomNotificationOverrides');
  const { getSettings, setSettings } = await import('./settings');

  setSettings(getSettings());
  const blob = JSON.parse(store.get('settings') ?? '{}') as {
    notificationSettings: Record<string, unknown>;
  };
  assert.equal(blob.notificationSettings.roomOverrides, undefined);

  assert.deepEqual(createStore().get(makeRoomNotificationOverridesAtom(USER_ID)), OVERRIDES);
  assert.deepEqual(
    JSON.parse(store.get(`roomNotificationOverrides${USER_ID}`) ?? 'null'),
    OVERRIDES
  );
});
