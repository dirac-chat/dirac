import test from 'node:test';
import assert from 'node:assert/strict';

// The hidden-media mirror on the backend's streams, driven with stand-ins for
// the replica's value stores. Stubs as in `accountDataMirror.test.ts`.
const storage = new Map<string, string>();
const globals = globalThis as unknown as Record<string, unknown>;
globals.localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
};
globals.window = {
  navigator: { userAgent: 'node' },
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
};

const USER_ID = '@dana:example.test';
const TYPE = 'chat.dirac.hidden_media';

class FakeValue<T> {
  value: T | undefined;

  private listeners = new Set<() => void>();

  constructor(value?: T) {
    this.value = value;
  }

  get = () => this.value;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  emit(value: T) {
    this.value = value;
    this.listeners.forEach((listener) => listener());
  }
}

const setup = async (options: {
  local: string[];
  /** The stream's first value; `undefined` while the backend holds it back. */
  stored: unknown;
  joined?: boolean;
}) => {
  storage.clear();
  storage.set(`hiddenMedia${USER_ID}`, JSON.stringify(options.local));
  if (options.joined) storage.set(`hiddenMediaSyncJoined${USER_ID}`, 'true');
  const { AccountDataMirror } = await import('./accountDataMirror');
  const { backendAccountDataSource } = await import('./backendAccountDataSource');
  const { makeHiddenMediaAtom } = await import('./hiddenMedia');
  const { makeHiddenMediaMirrorConfig } = await import('./hiddenMediaSync');
  const { createStore } = await import('jotai');

  const data = new FakeValue<unknown>(options.stored);
  const writes: Array<{ type: string; content: unknown }> = [];
  const source = backendAccountDataSource({
    data: { [TYPE]: data },
    setData: async (type, content) => {
      writes.push({ type, content });
    },
  });

  const store = createStore();
  const hiddenMediaAtom = makeHiddenMediaAtom(USER_ID);
  const mirror = new AccountDataMirror(
    source,
    makeHiddenMediaMirrorConfig({
      userId: USER_ID,
      store,
      hiddenMediaAtom,
      setSyncEnabled: () => undefined,
    }),
    { syncEnabled: true }
  );
  const hidden = () => Array.from(store.get(hiddenMediaAtom)).sort();
  const hide = (key: string) => store.set(hiddenMediaAtom, { type: 'HIDE', key });

  return { mirror, data, writes, hidden, hide };
};

test('nothing is adopted before the stream sends its first value', async () => {
  // The backend holds that value back until the first sync of this run has
  // been applied (the live test `account_data_after_sync_is_never_the_stale_copy`).
  const { mirror, data, writes, hidden } = await setup({
    local: ['user:@erin:example.test'],
    stored: undefined,
    joined: true,
  });

  assert.equal(mirror.ready, false);
  assert.deepEqual(hidden(), ['user:@erin:example.test']);

  data.emit({ user_ids: ['@erin:example.test', '@gale:example.test'], room_ids: [] });

  assert.equal(mirror.ready, true);
  assert.deepEqual(hidden(), ['user:@erin:example.test', 'user:@gale:example.test']);
  assert.equal(writes.length, 0);
});

test('a hide before the first value is kept, and written once the account is known', async () => {
  const { mirror, data, writes, hidden, hide } = await setup({
    local: [],
    stored: undefined,
    joined: true,
  });

  hide('user:@finn:example.test');
  // Written now, the list would take out what other devices hid meanwhile.
  assert.equal(writes.length, 0);
  assert.equal(storage.has(`hiddenMediaSyncWaiting${USER_ID}`), true);

  data.emit({ user_ids: ['@gale:example.test'], room_ids: [] });
  assert.equal(mirror.ready, true);
  assert.deepEqual(hidden(), ['user:@finn:example.test', 'user:@gale:example.test']);
  assert.deepEqual(writes, [
    {
      type: TYPE,
      content: { user_ids: ['@gale:example.test', '@finn:example.test'], room_ids: [] },
    },
  ]);
});

test('on a new device, a hide before the first value joins the account list', async () => {
  const { mirror, data, writes, hidden, hide } = await setup({
    local: [],
    stored: undefined,
  });

  // Not joined yet: held back until the gate opens.
  hide('user:@finn:example.test');
  assert.equal(writes.length, 0);

  data.emit({ user_ids: ['@gale:example.test'], room_ids: [] });

  assert.equal(mirror.status, 'synced');
  assert.deepEqual(hidden(), ['user:@finn:example.test', 'user:@gale:example.test']);
  assert.deepEqual(writes, [
    {
      type: TYPE,
      content: { user_ids: ['@gale:example.test', '@finn:example.test'], room_ids: [] },
    },
  ]);
});

test('a new device with its own list is asked, and writes nothing', async () => {
  const { mirror, data, writes, hidden } = await setup({
    local: ['user:@erin:example.test'],
    stored: undefined,
  });

  data.emit({ user_ids: ['@gale:example.test'], room_ids: [] });

  assert.equal(mirror.ready, true);
  assert.equal(mirror.status, 'pending-join');
  assert.deepEqual(hidden(), ['user:@erin:example.test']);
  assert.equal(writes.length, 0);
});

test('an account without the event is seeded through account.setData', async () => {
  const { mirror, writes } = await setup({
    local: ['user:@erin:example.test', 'media:mxc://example.test/abc'],
    stored: null,
  });

  assert.equal(mirror.status, 'synced');
  assert.deepEqual(writes, [
    { type: TYPE, content: { user_ids: ['@erin:example.test'], room_ids: [] } },
  ]);
});

test('a change on this device is written, and one from elsewhere adopted', async () => {
  const { data, writes, hidden, hide } = await setup({
    local: [],
    stored: { user_ids: [], room_ids: [] },
    joined: true,
  });

  hide('user:@erin:example.test');
  assert.deepEqual(writes, [
    { type: TYPE, content: { user_ids: ['@erin:example.test'], room_ids: [] } },
  ]);

  // The echo changes nothing; another device's change is adopted.
  data.emit({ user_ids: ['@erin:example.test'], room_ids: [] });
  data.emit({ user_ids: ['@erin:example.test'], room_ids: ['!lake:example.test'] });
  assert.deepEqual(hidden(), ['room:!lake:example.test', 'user:@erin:example.test']);
  assert.equal(writes.length, 1);
});

test('content that is not a list reads as an empty one', async () => {
  const { mirror, hidden } = await setup({
    local: [],
    stored: { user_ids: 'nope', room_ids: [7, '!lake:example.test'] },
    joined: true,
  });

  assert.equal(mirror.status, 'synced');
  assert.deepEqual(hidden(), ['room:!lake:example.test']);
});
