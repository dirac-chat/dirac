import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { ValueSource } from './backendAccountDataSource';

// The mirror's decision table, driven against a fake client. Stubs as in
// `settings.test.ts` — they have to be installed before the module tree is
// evaluated, hence the dynamic import below.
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

const loadMirror = async () => ({
  ...(await import('./accountDataMirror')),
  ...(await import('./backendAccountDataSource')),
});
const loadHiddenMedia = async () => ({
  ...(await import('./hiddenMedia')),
  ...(await import('./hiddenMediaSync')),
});

const USER_ID = '@alice:test';
const FEATURE = 'testFeature';
const MARKER_KEY = `${FEATURE}SyncJoined${USER_ID}`;
const REMOTE_TYPE = 'app.test.picture';

class FakeAccountData {
  private listeners = new Map<string, Set<() => void>>();

  accountData = new Map<string, unknown>();

  ready = true;

  setAccountDataCalls: Array<{ type: string; content: unknown }> = [];

  failSetAccountData = false;

  /** Whether a successful write appears in the stream immediately. */
  echoOnSet = true;

  stream(type: string): ValueSource<unknown> {
    const listeners = new Set<() => void>();
    this.listeners.set(type, listeners);
    return {
      get: () => (this.ready ? this.accountData.get(type) ?? null : undefined),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }

  setData = async (type: string, content: unknown) => {
    if (this.failSetAccountData) throw new Error('offline');
    this.setAccountDataCalls.push({ type, content });
    if (this.echoOnSet) this.accountData.set(type, content);
  };

  firstSync() {
    this.ready = true;
    this.listeners.forEach((listeners) => listeners.forEach((listener) => listener()));
  }

  emitAccountData(type: string, content: unknown) {
    this.accountData.set(type, content);
    if (this.ready) this.listeners.get(type)?.forEach((listener) => listener());
  }
}

const sameIds = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  const bSet = new Set(b);
  return a.every((id) => bSet.has(id));
};

/** A minimal stand-in for a feature's per-account atom. */
const makeLocalStore = (initial: string[]) => {
  let value = initial;
  const listeners = new Set<() => void>();

  return {
    store: {
      read: () => value,
      write: (next: string[]) => {
        // The real `SET_SYNCED` actions no-op when nothing changes, which is
        // half of what breaks the echo loop.
        if (sameIds(value, next)) return;
        value = [...next];
        listeners.forEach((listener) => listener());
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    /** A local edit, i.e. what the feature's UI does. */
    edit: (next: string[]) => {
      value = [...next];
      listeners.forEach((listener) => listener());
    },
    read: () => value,
  };
};

const setup = async (options: {
  local: string[];
  remote?: string[];
  joined?: boolean;
  syncEnabled?: boolean;
  ready?: boolean;
}) => {
  storage.clear();
  const { AccountDataMirror, backendAccountDataSource } = await loadMirror();
  const client = new FakeAccountData();
  client.ready = options.ready ?? true;
  if (options.remote !== undefined) client.accountData.set(REMOTE_TYPE, { ids: options.remote });
  if (options.joined) storage.set(MARKER_KEY, 'true');

  const local = makeLocalStore(options.local);
  const switchCalls: boolean[] = [];

  const mirror = new AccountDataMirror<string[]>(
    backendAccountDataSource({
      data: { [REMOTE_TYPE]: client.stream(REMOTE_TYPE) },
      setData: client.setData,
    }),
    {
      feature: FEATURE,
      userId: USER_ID,
      remoteEventTypes: [REMOTE_TYPE],
      local: local.store,
      empty: [],
      readRemote: (source) => {
        const content = source.get(REMOTE_TYPE) as { ids?: string[] } | undefined;
        if (content === undefined) return undefined;
        return Array.isArray(content.ids) ? content.ids : [];
      },
      pushRemote: async (source, picture) => {
        await source.set(REMOTE_TYPE, { ids: picture });
      },
      equals: sameIds,
      isEmpty: (picture) => picture.length === 0,
      count: (picture) => picture.length,
      setSyncEnabled: (enabled) => switchCalls.push(enabled),
    },
    { syncEnabled: options.syncEnabled ?? true }
  );

  return {
    mirror,
    client,
    local,
    switchCalls,
    joined: () => storage.get(MARKER_KEY) !== undefined,
  };
};

test('remote absent and local empty: nothing pushed, marker set', async () => {
  const { mirror, client, joined } = await setup({ local: [] });

  assert.equal(mirror.status, 'synced');
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.equal(joined(), true);
});

test('remote absent and local non-empty: local seeds the account, marker set', async () => {
  const { mirror, client, joined } = await setup({ local: ['a'] });

  assert.equal(mirror.status, 'synced');
  assert.deepEqual(client.setAccountDataCalls, [{ type: REMOTE_TYPE, content: { ids: ['a'] } }]);
  assert.equal(joined(), true);
});

test('remote present with the marker set: remote is adopted', async () => {
  const { mirror, client, local } = await setup({ local: ['b'], remote: ['a'], joined: true });

  assert.equal(mirror.status, 'synced');
  assert.deepEqual(local.read(), ['a']);
  assert.equal(client.setAccountDataCalls.length, 0);
});

test('remote present, marker unset, local empty: remote is adopted and the marker set', async () => {
  const { mirror, local, joined } = await setup({ local: [], remote: ['a'] });

  assert.equal(mirror.status, 'synced');
  assert.deepEqual(local.read(), ['a']);
  assert.equal(joined(), true);
});

test('remote present, marker unset, local equal: marker set silently, no prompt', async () => {
  const { mirror, client, joined } = await setup({ local: ['a'], remote: ['a'] });

  assert.equal(mirror.status, 'synced');
  assert.equal(mirror.needsJoinPrompt(), false);
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.equal(joined(), true);
});

test('remote present, marker unset, local differs: pending-join, nothing moves', async () => {
  const { mirror, client, local, joined } = await setup({ local: ['b'], remote: ['a'] });

  assert.equal(mirror.status, 'pending-join');
  assert.equal(mirror.needsJoinPrompt(), true);
  assert.deepEqual(local.read(), ['b']);
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.equal(joined(), false);
});

test('pending-join freezes the device: remote ignored, local not pushed', async () => {
  const { mirror, client, local } = await setup({ local: ['b'], remote: ['a'] });
  assert.equal(mirror.status, 'pending-join');

  client.emitAccountData(REMOTE_TYPE, { ids: ['a', 'c'] });
  assert.deepEqual(local.read(), ['b']);

  local.edit(['b', 'd']);
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.equal(mirror.status, 'pending-join');
});

test('the mirror waits for account data from the first sync', async () => {
  const { mirror, client, local } = await setup({
    local: ['b'],
    remote: ['a'],
    joined: true,
    ready: false,
  });

  assert.deepEqual(local.read(), ['b']);

  client.firstSync();
  assert.deepEqual(local.read(), ['a']);
  assert.equal(mirror.status, 'synced');
});

test('a local write before the gate opens pushes instead of adopting', async () => {
  const { client, local } = await setup({
    local: ['b'],
    remote: ['a'],
    joined: true,
    ready: false,
  });

  local.edit(['b', 'c']);
  client.firstSync();

  assert.deepEqual(local.read(), ['b', 'c']);
  assert.deepEqual(client.setAccountDataCalls[0], {
    type: REMOTE_TYPE,
    content: { ids: ['b', 'c'] },
  });
});

test('adopting a remote update does not echo back a push', async () => {
  const { client, local } = await setup({ local: ['a'], remote: ['a'], joined: true });

  client.emitAccountData(REMOTE_TYPE, { ids: ['a', 'b'] });

  assert.deepEqual(local.read(), ['a', 'b']);
  assert.equal(client.setAccountDataCalls.length, 0);
});

test('a local edit while synced is pushed', async () => {
  const { client, local } = await setup({ local: ['a'], remote: ['a'], joined: true });

  local.edit(['a', 'b']);

  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['a', 'b'] } },
  ]);
});

test('with sync off nothing is adopted and nothing is pushed', async () => {
  const { mirror, client, local } = await setup({
    local: ['b'],
    remote: ['a'],
    joined: true,
    syncEnabled: false,
  });

  assert.equal(mirror.status, 'off');
  client.emitAccountData(REMOTE_TYPE, { ids: ['a', 'c'] });
  assert.deepEqual(local.read(), ['b']);

  local.edit(['b', 'd']);
  assert.equal(client.setAccountDataCalls.length, 0);
});

test("join('remote') adopts the account and turns the switch on last", async () => {
  const { mirror, client, local, switchCalls, joined } = await setup({
    local: ['b'],
    remote: ['a'],
    syncEnabled: false,
  });
  assert.equal(mirror.status, 'off');

  await mirror.join('remote');

  assert.deepEqual(local.read(), ['a']);
  assert.equal(joined(), true);
  assert.deepEqual(switchCalls, [true]);
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.equal(mirror.status, 'synced');
});

test("join('local') rewrites the account, then sets the marker and the switch", async () => {
  // Echo already landed, i.e. `setAccountData` resolved after the account data
  // came back: exactly one push and nothing left to reconcile.
  const { mirror, client, local, switchCalls, joined } = await setup({
    local: ['b'],
    remote: ['a'],
    syncEnabled: false,
  });

  await mirror.join('local');

  assert.deepEqual(local.read(), ['b']);
  assert.deepEqual(client.setAccountDataCalls, [{ type: REMOTE_TYPE, content: { ids: ['b'] } }]);
  assert.equal(joined(), true);
  assert.deepEqual(switchCalls, [true]);
  assert.equal(mirror.status, 'synced');
});

test("a rejected join('local') leaves the switch and the marker untouched", async () => {
  const { mirror, client, local, switchCalls, joined } = await setup({
    local: ['b'],
    remote: ['a'],
  });
  assert.equal(mirror.status, 'pending-join');
  client.failSetAccountData = true;

  await assert.rejects(() => mirror.join('local'));

  assert.equal(joined(), false);
  assert.deepEqual(switchCalls, []);
  assert.deepEqual(local.read(), ['b']);
  assert.equal(mirror.status, 'pending-join');
});

test("leave('current') keeps this device's picture and never touches remote", async () => {
  const { mirror, client, local, switchCalls } = await setup({
    local: ['a'],
    remote: ['a'],
    joined: true,
  });

  mirror.leave('current');

  assert.deepEqual(local.read(), ['a']);
  assert.deepEqual(client.accountData.get(REMOTE_TYPE), { ids: ['a'] });
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.deepEqual(switchCalls, [false]);
  assert.equal(mirror.status, 'off');
});

test("leave('none') clears local without touching remote", async () => {
  const { mirror, client, local, switchCalls } = await setup({
    local: ['a'],
    remote: ['a'],
    joined: true,
  });

  mirror.leave('none');

  assert.deepEqual(local.read(), []);
  assert.deepEqual(client.accountData.get(REMOTE_TYPE), { ids: ['a'] });
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.deepEqual(switchCalls, [false]);
  assert.equal(mirror.status, 'off');
});

test('counts feed the prompt copy from both sides', async () => {
  const { mirror } = await setup({ local: ['b', 'c'], remote: ['a'] });

  assert.deepEqual(mirror.counts(), { local: 2, remote: 1 });
});

test('an absent remote is never worth a join prompt', async () => {
  const { mirror } = await setup({ local: ['a', 'b'] });

  assert.equal(mirror.needsJoinPrompt(), false);
});

test('a device that has been syncing all along takes the marker retroactively', async () => {
  storage.clear();
  const { AccountDataMirror, backendAccountDataSource } = await loadMirror();
  const { makeHiddenMediaAtom, makeHiddenMediaMirrorConfig } = await loadHiddenMedia();
  const { createStore } = await import('jotai');

  storage.set(`hiddenMedia${USER_ID}`, JSON.stringify(['user:@bob:test', 'media:mxc://a/b']));
  const client = new FakeAccountData();
  client.accountData.set('chat.dirac.hidden_media', {
    user_ids: ['@bob:test'],
    room_ids: [],
  });

  const store = createStore();
  const hiddenMediaAtom = makeHiddenMediaAtom(USER_ID);
  const switchCalls: boolean[] = [];
  const mirror = new AccountDataMirror(
    backendAccountDataSource({
      data: { 'chat.dirac.hidden_media': client.stream('chat.dirac.hidden_media') },
      setData: client.setData,
    }),
    makeHiddenMediaMirrorConfig({
      userId: USER_ID,
      store,
      hiddenMediaAtom,
      setSyncEnabled: (enabled) => switchCalls.push(enabled),
    }),
    { syncEnabled: true }
  );

  assert.equal(mirror.status, 'synced');
  assert.equal(mirror.needsJoinPrompt(), false);
  assert.equal(storage.get(`hiddenMediaSyncJoined${USER_ID}`), 'true');
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.deepEqual(switchCalls, []);
  // The device-local `media:` namespace is untouched by a whole-picture write.
  assert.equal(store.get(hiddenMediaAtom).has('media:mxc://a/b'), true);
});

test('a hidden-media device that opted out and drifted lands on pending-join', async () => {
  storage.clear();
  const { AccountDataMirror, backendAccountDataSource } = await loadMirror();
  const { makeHiddenMediaAtom, makeHiddenMediaMirrorConfig } = await loadHiddenMedia();
  const { createStore } = await import('jotai');

  storage.set(`hiddenMedia${USER_ID}`, JSON.stringify(['user:@carol:test']));
  const client = new FakeAccountData();
  client.accountData.set('chat.dirac.hidden_media', {
    user_ids: ['@bob:test'],
    room_ids: ['!room:test'],
  });

  const store = createStore();
  const hiddenMediaAtom = makeHiddenMediaAtom(USER_ID);
  const mirror = new AccountDataMirror(
    backendAccountDataSource({
      data: { 'chat.dirac.hidden_media': client.stream('chat.dirac.hidden_media') },
      setData: client.setData,
    }),
    makeHiddenMediaMirrorConfig({
      userId: USER_ID,
      store,
      hiddenMediaAtom,
      setSyncEnabled: () => undefined,
    }),
    { syncEnabled: true }
  );

  assert.equal(mirror.status, 'pending-join');
  assert.deepEqual(mirror.counts(), { local: 1, remote: 2 });
  assert.equal(storage.get(`hiddenMediaSyncJoined${USER_ID}`), undefined);
  assert.equal(store.get(hiddenMediaAtom).has('user:@carol:test'), true);
  assert.equal(client.setAccountDataCalls.length, 0);
});

test("join('local') survives an echo that has not landed yet", async () => {
  const { mirror, client, local, switchCalls, joined } = await setup({
    local: ['b'],
    remote: ['a'],
    syncEnabled: false,
  });
  client.echoOnSet = false;

  await mirror.join('local');

  // The reconcile that follows the switch flip still reads the pre-join remote,
  // so it pushes again rather than adopting it. A repeated write of the same
  // picture is harmless; adopting would have thrown the user's answer away.
  assert.equal(client.setAccountDataCalls.length > 0, true);
  assert.equal(
    client.setAccountDataCalls.every(
      (call) => JSON.stringify(call.content) === JSON.stringify({ ids: ['b'] })
    ),
    true
  );
  assert.deepEqual(local.read(), ['b']);
  assert.equal(joined(), true);
  assert.deepEqual(switchCalls, [true]);

  // And when the echo finally arrives it changes nothing.
  const pushes = client.setAccountDataCalls.length;
  client.emitAccountData(REMOTE_TYPE, { ids: ['b'] });
  assert.deepEqual(local.read(), ['b']);
  assert.equal(client.setAccountDataCalls.length, pushes);
});

test("join('remote') with no remote at all leaves local alone", async () => {
  const { mirror, local, switchCalls, joined } = await setup({
    local: ['a'],
    joined: true,
    syncEnabled: false,
  });

  await mirror.join('remote');

  assert.deepEqual(local.read(), ['a']);
  assert.equal(joined(), true);
  assert.deepEqual(switchCalls, [true]);
  assert.equal(mirror.status, 'synced');
});

test('a pre-gate write on an already-synced device pushes, and never prompts', async () => {
  // A local edit can happen before the first account data stream value.
  // The baseline is what says this device had been syncing all along.
  const { mirror, client, local, joined } = await setup({
    local: ['a'],
    remote: ['a'],
    ready: false,
  });

  local.edit(['a', 'b']);
  assert.equal(client.setAccountDataCalls.length, 0);

  client.firstSync();

  assert.equal(mirror.status, 'synced');
  assert.equal(joined(), true);
  assert.deepEqual(local.read(), ['a', 'b']);
  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['a', 'b'] } },
  ]);
});

test('a pre-gate write on a device that had drifted still lands on pending-join', async () => {
  const { mirror, client, local, joined } = await setup({
    local: ['b'],
    remote: ['a'],
    ready: false,
  });

  local.edit(['b', 'c']);
  client.firstSync();

  assert.equal(mirror.status, 'pending-join');
  assert.equal(joined(), false);
  assert.deepEqual(local.read(), ['b', 'c']);
  assert.equal(client.setAccountDataCalls.length, 0);
});

test('a remote update arriving before the marker exists is ignored', async () => {
  const { mirror, client, local } = await setup({ local: ['b'], ready: false });

  client.emitAccountData(REMOTE_TYPE, { ids: ['a'] });
  assert.deepEqual(local.read(), ['b']);

  client.firstSync();
  assert.equal(mirror.status, 'pending-join');
  assert.deepEqual(local.read(), ['b']);
});

test('a failed push leaves local applied and the next change retries', async () => {
  const { client, local } = await setup({ local: ['a'], remote: ['a'], joined: true });
  client.failSetAccountData = true;

  local.edit(['a', 'b']);

  assert.deepEqual(local.read(), ['a', 'b']);
  assert.equal(client.setAccountDataCalls.length, 0);

  client.failSetAccountData = false;
  local.edit(['a', 'b', 'c']);

  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['a', 'b', 'c'] } },
  ]);
});

test('a picture emptied by a cleared storage is not pushed', async () => {
  const { mirror, client, local } = await setup({ local: ['a'], remote: ['a'], joined: true });
  storage.clear();
  local.edit([]);
  assert.equal(client.setAccountDataCalls.length, 0);
  mirror.dispose();
});

test('a storage cleared before the gate opens is not pushed once it does', async () => {
  const { mirror, client, local } = await setup({
    local: ['a'],
    remote: ['a'],
    joined: true,
    ready: false,
  });
  storage.clear();
  local.edit([]);
  client.firstSync();
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.deepEqual(local.read(), ['a']);
  mirror.dispose();
});

const HIDDEN_KEY = `hiddenMedia${USER_ID}`;
const HIDDEN_TYPE = 'chat.dirac.hidden_media';

/**
 * The real hidden-media lists of an account with a person and a room hidden,
 * synced, and another tab that writes to the same storage.
 */
const setupHiddenMedia = async (t: TestContext) => {
  storage.clear();
  const { AccountDataMirror, backendAccountDataSource } = await loadMirror();
  const { makeHiddenMediaAtom, makeHiddenMediaMirrorConfig } = await loadHiddenMedia();
  const { createStore } = await import('jotai');
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const listeners = new Set<(event: { key: string | null; newValue: string | null }) => void>();
  const page = globals.window as { addEventListener: unknown; removeEventListener: unknown };
  const { addEventListener, removeEventListener } = page;
  page.addEventListener = (type: string, listener: () => void) => {
    if (type === 'storage') listeners.add(listener);
  };
  page.removeEventListener = (_type: string, listener: () => void) => listeners.delete(listener);

  storage.set(HIDDEN_KEY, JSON.stringify(['media:mxc://x/a', 'user:@bob:test', 'room:!a:test']));
  storage.set(`hiddenMediaSyncJoined${USER_ID}`, 'true');
  const client = new FakeAccountData();
  client.accountData.set(HIDDEN_TYPE, { user_ids: ['@bob:test'], room_ids: ['!a:test'] });

  const store = createStore();
  const hiddenMediaAtom = makeHiddenMediaAtom(USER_ID);
  const mirror = new AccountDataMirror(
    backendAccountDataSource({
      data: { [HIDDEN_TYPE]: client.stream(HIDDEN_TYPE) },
      setData: client.setData,
    }),
    makeHiddenMediaMirrorConfig({ userId: USER_ID, store, hiddenMediaAtom, setSyncEnabled() {} }),
    { syncEnabled: true }
  );
  t.after(() => {
    mirror.dispose();
    Object.assign(page, { addEventListener, removeEventListener });
  });

  const tell = (key: string | null, newValue: string | null) =>
    listeners.forEach((listener) => listener({ key, newValue }));
  return {
    client,
    read: () => [...store.get(hiddenMediaAtom)],
    hide: (key: string) => store.set(hiddenMediaAtom, { type: 'HIDE', key }),
    otherTab(key: string, value: string | null) {
      if (value === null) storage.delete(key);
      else storage.set(key, value);
      tell(key, value);
    },
    clearInOtherTab() {
      storage.clear();
      tell(null, null);
    },
  };
};

test('hidden media: a storage cleared in another tab leaves the account and the lists', async (t) => {
  const { client, read, clearInOtherTab } = await setupHiddenMedia(t);
  const before = read();
  clearInOtherTab();
  t.mock.timers.tick(5000);
  assert.deepEqual(read(), before);
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.equal(storage.size, 0, 'nothing is written back');
});

test('hidden media: lists another tab removed come back from the account', async (t) => {
  const { client, read, hide, otherTab } = await setupHiddenMedia(t);
  otherTab(HIDDEN_KEY, null);
  assert.equal(client.setAccountDataCalls.length, 0);
  // What is hidden meanwhile does not go up without the rest.
  hide('user:@carol:test');
  assert.equal(client.setAccountDataCalls.length, 0);

  t.mock.timers.tick(5000);
  assert.deepEqual(read().sort(), ['room:!a:test', 'user:@bob:test']);
  assert.equal(client.setAccountDataCalls.length, 0);

  hide('user:@carol:test');
  assert.deepEqual(client.setAccountDataCalls, [
    {
      type: HIDDEN_TYPE,
      content: { user_ids: ['@bob:test', '@carol:test'], room_ids: ['!a:test'] },
    },
  ]);
});

test('hidden media: an account removed key by key is not written again', async (t) => {
  const { client, otherTab } = await setupHiddenMedia(t);
  otherTab(HIDDEN_KEY, null);
  otherTab(`hiddenMediaSyncJoined${USER_ID}`, null);
  t.mock.timers.tick(5000);
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.equal(storage.size, 0);
});

test('hidden media: a stored value of another shape never reaches the account', async (t) => {
  const { client, read, otherTab } = await setupHiddenMedia(t);
  // The last can be taken for a list, of single letters.
  ['5', '{}', 'null', '["cut o', '"text"'].forEach((text) => {
    otherTab(HIDDEN_KEY, text);
    t.mock.timers.tick(5000);
    assert.equal(client.setAccountDataCalls.length, 0, text);
    assert.ok(read().includes('user:@bob:test'), text);
    assert.ok(read().includes('room:!a:test'), text);
  });
});

test('hidden media: lists another tab chose are still pushed', async (t) => {
  const { client, otherTab } = await setupHiddenMedia(t);
  otherTab(HIDDEN_KEY, '[]');
  assert.deepEqual(client.setAccountDataCalls, [
    { type: HIDDEN_TYPE, content: { user_ids: [], room_ids: [] } },
  ]);
});

test('hidden media: a differently ordered account list is still equal', async () => {
  storage.clear();
  const { AccountDataMirror, backendAccountDataSource } = await loadMirror();
  const { makeHiddenMediaAtom, makeHiddenMediaMirrorConfig } = await loadHiddenMedia();
  const { createStore } = await import('jotai');

  storage.set(
    `hiddenMedia${USER_ID}`,
    JSON.stringify(['user:@bob:test', 'user:@carol:test', 'room:!a:test', 'room:!b:test'])
  );
  const client = new FakeAccountData();
  client.accountData.set('chat.dirac.hidden_media', {
    user_ids: ['@carol:test', '@bob:test'],
    room_ids: ['!b:test', '!a:test'],
  });

  const store = createStore();
  const hiddenMediaAtom = makeHiddenMediaAtom(USER_ID);
  const switchCalls: boolean[] = [];
  const mirror = new AccountDataMirror(
    backendAccountDataSource({
      data: { 'chat.dirac.hidden_media': client.stream('chat.dirac.hidden_media') },
      setData: client.setData,
    }),
    makeHiddenMediaMirrorConfig({
      userId: USER_ID,
      store,
      hiddenMediaAtom,
      setSyncEnabled: (enabled) => switchCalls.push(enabled),
    }),
    { syncEnabled: true }
  );

  assert.equal(mirror.status, 'synced');
  assert.equal(mirror.needsJoinPrompt(), false);
  assert.equal(storage.get(`hiddenMediaSyncJoined${USER_ID}`), 'true');
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.deepEqual(switchCalls, []);
});
