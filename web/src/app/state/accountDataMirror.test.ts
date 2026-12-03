import test from 'node:test';
import assert from 'node:assert/strict';
import { MatrixClient } from 'matrix-js-sdk';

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
  ...(await import('./mxAccountDataSource')),
});
const loadHiddenMedia = async () => ({
  ...(await import('./hiddenMedia')),
  ...(await import('./hiddenMediaSync')),
});

const USER_ID = '@alice:test';
const FEATURE = 'testFeature';
const MARKER_KEY = `${FEATURE}SyncJoined${USER_ID}`;
const REMOTE_TYPE = 'app.test.picture';

const SYNCING = 'SYNCING';
const PREPARED = 'PREPARED';

type Listener = (...args: any[]) => void;

class FakeClient {
  private listeners = new Map<string, Listener[]>();

  accountData = new Map<string, any>();

  syncState: string | null = null;

  setAccountDataCalls: Array<{ type: string; content: any }> = [];

  failSetAccountData = false;

  /**
   * Whether a successful `setAccountData` immediately shows up in the client's
   * own account data. Real `setAccountData` awaits the echo, but a write that
   * goes another way, such as a room mute's push rule, may not, so the
   * deferred case is the one worth pinning: the picture the mirror pushed must
   * not be clobbered by a remote that has not caught up yet.
   */
  echoOnSet = true;

  on(event: string, listener: Listener) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  removeListener(event: string, listener: Listener) {
    const list = (this.listeners.get(event) ?? []).filter((item) => item !== listener);
    this.listeners.set(event, list);
    return this;
  }

  getSyncState() {
    return this.syncState;
  }

  getAccountData(type: string) {
    const content = this.accountData.get(type);
    if (content === undefined) return undefined;
    return { getType: () => type, getContent: () => content };
  }

  setAccountData(type: string, content: any) {
    if (this.failSetAccountData) return Promise.reject(new Error('offline'));
    this.setAccountDataCalls.push({ type, content });
    if (this.echoOnSet) this.accountData.set(type, content);
    return Promise.resolve({});
  }

  emitSync(state: string, data?: { fromCache?: boolean }) {
    this.syncState = state;
    (this.listeners.get('sync') ?? []).forEach((listener) => listener(state, null, data));
  }

  emitAccountData(type: string, content: any) {
    this.accountData.set(type, content);
    (this.listeners.get('accountData') ?? []).forEach((listener) =>
      listener({ getType: () => type, getContent: () => content })
    );
  }

  asClient(): MatrixClient {
    return this as unknown as MatrixClient;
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
  syncState?: string | null;
}) => {
  storage.clear();
  const { AccountDataMirror, mxAccountDataSource } = await loadMirror();
  const client = new FakeClient();
  client.syncState = options.syncState === undefined ? SYNCING : options.syncState;
  if (options.remote !== undefined) client.accountData.set(REMOTE_TYPE, { ids: options.remote });
  if (options.joined) storage.set(MARKER_KEY, 'true');

  const local = makeLocalStore(options.local);
  const switchCalls: boolean[] = [];

  const mirror = new AccountDataMirror<string[]>(
    mxAccountDataSource(client.asClient()),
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

test('the server-truth gate holds a cached PREPARED back', async () => {
  const { mirror, client, local } = await setup({
    local: ['b'],
    remote: ['a'],
    joined: true,
    syncState: null,
  });

  client.emitSync(PREPARED, { fromCache: true });
  assert.deepEqual(local.read(), ['b']);

  client.emitSync(SYNCING);
  assert.deepEqual(local.read(), ['a']);
  assert.equal(mirror.status, 'synced');
});

test('a local write before the gate opens pushes instead of adopting', async () => {
  const { client, local } = await setup({
    local: ['b'],
    remote: ['a'],
    joined: true,
    syncState: null,
  });

  local.edit(['b', 'c']);
  client.emitSync(SYNCING);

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
  const { AccountDataMirror, mxAccountDataSource } = await loadMirror();
  const { makeHiddenMediaAtom, makeHiddenMediaMirrorConfig } = await loadHiddenMedia();
  const { createStore } = await import('jotai');

  storage.set(`hiddenMedia${USER_ID}`, JSON.stringify(['user:@bob:test', 'media:mxc://a/b']));
  const client = new FakeClient();
  client.syncState = SYNCING;
  client.accountData.set('chat.dirac.hidden_media', {
    user_ids: ['@bob:test'],
    room_ids: [],
  });

  const store = createStore();
  const hiddenMediaAtom = makeHiddenMediaAtom(USER_ID);
  const switchCalls: boolean[] = [];
  const mirror = new AccountDataMirror(
    mxAccountDataSource(client.asClient()),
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
  const { AccountDataMirror, mxAccountDataSource } = await loadMirror();
  const { makeHiddenMediaAtom, makeHiddenMediaMirrorConfig } = await loadHiddenMedia();
  const { createStore } = await import('jotai');

  storage.set(`hiddenMedia${USER_ID}`, JSON.stringify(['user:@carol:test']));
  const client = new FakeClient();
  client.syncState = SYNCING;
  client.accountData.set('chat.dirac.hidden_media', {
    user_ids: ['@bob:test'],
    room_ids: ['!room:test'],
  });

  const store = createStore();
  const hiddenMediaAtom = makeHiddenMediaAtom(USER_ID);
  const mirror = new AccountDataMirror(
    mxAccountDataSource(client.asClient()),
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
  // The UI is live before the gate opens (ClientRoot releases on any PREPARED,
  // cached included), so this is a hide made in the first seconds of the first
  // launch after the upgrade. The marker does not exist yet; the baseline is
  // what says this device had been syncing all along.
  const { mirror, client, local, joined } = await setup({
    local: ['a'],
    remote: ['a'],
    syncState: null,
  });

  local.edit(['a', 'b']);
  assert.equal(client.setAccountDataCalls.length, 0);

  client.emitSync(SYNCING);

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
    syncState: null,
  });

  local.edit(['b', 'c']);
  client.emitSync(SYNCING);

  assert.equal(mirror.status, 'pending-join');
  assert.equal(joined(), false);
  assert.deepEqual(local.read(), ['b', 'c']);
  assert.equal(client.setAccountDataCalls.length, 0);
});

test('a remote update arriving before the marker exists is ignored', async () => {
  const { mirror, client, local } = await setup({ local: ['b'], syncState: null });

  client.emitAccountData(REMOTE_TYPE, { ids: ['a'] });
  assert.deepEqual(local.read(), ['b']);

  client.emitSync(SYNCING);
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

test('hidden media: a differently ordered account list is still equal', async () => {
  storage.clear();
  const { AccountDataMirror, mxAccountDataSource } = await loadMirror();
  const { makeHiddenMediaAtom, makeHiddenMediaMirrorConfig } = await loadHiddenMedia();
  const { createStore } = await import('jotai');

  storage.set(
    `hiddenMedia${USER_ID}`,
    JSON.stringify(['user:@bob:test', 'user:@carol:test', 'room:!a:test', 'room:!b:test'])
  );
  const client = new FakeClient();
  client.syncState = SYNCING;
  client.accountData.set('chat.dirac.hidden_media', {
    user_ids: ['@carol:test', '@bob:test'],
    room_ids: ['!b:test', '!a:test'],
  });

  const store = createStore();
  const hiddenMediaAtom = makeHiddenMediaAtom(USER_ID);
  const switchCalls: boolean[] = [];
  const mirror = new AccountDataMirror(
    mxAccountDataSource(client.asClient()),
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
