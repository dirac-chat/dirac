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
const WAITING_KEY = `${FEATURE}SyncWaiting${USER_ID}`;
const REMOTE_TYPE = 'app.test.picture';

class FakeAccountData {
  private listeners = new Map<string, Set<() => void>>();

  accountData = new Map<string, unknown>();

  ready = true;

  setAccountDataCalls: Array<{ type: string; content: unknown }> = [];

  failSetAccountData = false;

  /** Whether a successful write appears in the stream immediately. */
  echoOnSet = true;

  /** Answers of the homeserver that are held back. */
  held: Array<() => void> | undefined;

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
    const { held } = this;
    if (held) {
      await new Promise<void>((resolve) => {
        held.push(resolve);
      });
    }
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
  /** What an earlier run left on the device; the storage is empty without it. */
  stored?: Array<[string, string]>;
  /** Whether the homeserver takes writes from the start. */
  reachable?: boolean;
}) => {
  storage.clear();
  options.stored?.forEach(([key, value]) => storage.set(key, value));
  const { AccountDataMirror, backendAccountDataSource } = await loadMirror();
  const client = new FakeAccountData();
  client.ready = options.ready ?? true;
  client.failSetAccountData = options.reachable === false;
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
      merge: (base, picture, remote) =>
        remote
          .filter((id) => picture.includes(id) || !base.includes(id))
          .concat(picture.filter((id) => !base.includes(id) && !remote.includes(id))),
      restore: (stored) =>
        Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : [],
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
    waiting: () => storage.has(WAITING_KEY),
  };
};

/** Lets what follows an answer of the homeserver run. */
const settle = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

/** The next start of the app, on what this run stored. */
const restart = (local: string[], remote: string[] | undefined, ready = true) =>
  setup({ local, remote, ready, stored: [...storage] });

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

test('a local write before the gate opens is made to what the account has', async () => {
  // Another device took out `b` and added `a` while this one was closed.
  const { client, local } = await setup({
    local: ['b'],
    remote: ['a'],
    joined: true,
    ready: false,
  });

  local.edit(['b', 'c']);
  client.firstSync();

  assert.deepEqual(local.read(), ['a', 'c']);
  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['a', 'c'] } },
  ]);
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

test('a change that could not be sent survives a restart and is sent then', async () => {
  const first = await setup({ local: ['a'], remote: ['a'], joined: true });
  first.client.failSetAccountData = true;
  first.local.edit(['a', 'b']);
  await settle();
  first.mirror.dispose();
  assert.equal(first.waiting(), true);

  const { mirror, client, local, waiting } = await restart(['a', 'b'], ['a'], false);
  assert.deepEqual(local.read(), ['a', 'b']);
  assert.equal(client.setAccountDataCalls.length, 0);

  client.firstSync();
  await settle();

  assert.equal(mirror.status, 'synced');
  assert.deepEqual(local.read(), ['a', 'b']);
  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['a', 'b'] } },
  ]);
  assert.equal(waiting(), false);
});

test('a change made before the gate opened survives a run that never reached the account', async () => {
  const first = await setup({ local: ['a'], remote: ['a'], joined: true, ready: false });
  first.local.edit([]);
  first.mirror.dispose();

  const { client, local } = await restart([], ['a']);

  assert.deepEqual(local.read(), []);
  assert.deepEqual(client.setAccountDataCalls, [{ type: REMOTE_TYPE, content: { ids: [] } }]);
});

test('an unsent change is made to what other devices changed meanwhile, and theirs stays', async () => {
  const first = await setup({ local: ['a', 'b', 'c'], remote: ['a', 'b', 'c'], joined: true });
  first.client.failSetAccountData = true;
  // Here: `a` out, `mine` in. Elsewhere, before the next start: `b` out, `theirs` in.
  first.local.edit(['b', 'c', 'mine']);
  await settle();
  first.mirror.dispose();

  const { client, local, waiting } = await restart(['b', 'c', 'mine'], ['a', 'c', 'theirs']);
  await settle();

  assert.deepEqual(local.read(), ['c', 'theirs', 'mine']);
  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['c', 'theirs', 'mine'] } },
  ]);
  assert.equal(waiting(), false);
});

test('an update from another device does not take back an unsent change', async () => {
  const { client, local, waiting } = await setup({ local: ['a'], remote: ['a'], joined: true });
  client.failSetAccountData = true;
  local.edit(['a', 'mine']);
  await settle();

  client.emitAccountData(REMOTE_TYPE, { ids: ['a', 'theirs'] });
  await settle();
  assert.deepEqual(local.read(), ['a', 'theirs', 'mine']);
  assert.equal(waiting(), true);

  client.failSetAccountData = false;
  // Theirs is now part of the account: they take it out again.
  client.emitAccountData(REMOTE_TYPE, { ids: ['a'] });
  await settle();
  assert.deepEqual(local.read(), ['a', 'mine']);
  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['a', 'mine'] } },
  ]);
  assert.equal(waiting(), false);
});

test('an update that arrives while a change is under way is kept, and one push follows', async () => {
  const { client, local, waiting } = await setup({ local: ['a'], remote: ['a'], joined: true });
  client.held = [];
  client.echoOnSet = false;
  local.edit(['a', 'mine']);
  client.emitAccountData(REMOTE_TYPE, { ids: ['a', 'theirs'] });

  assert.deepEqual(local.read(), ['a', 'theirs', 'mine']);
  assert.equal(client.setAccountDataCalls.length, 1);
  assert.equal(waiting(), true);

  client.held.forEach((answer) => answer());
  client.held = undefined;
  await settle();

  assert.deepEqual(local.read(), ['a', 'theirs', 'mine']);
  assert.deepEqual(
    client.setAccountDataCalls.map((call) => call.content),
    [{ ids: ['a', 'mine'] }, { ids: ['a', 'theirs', 'mine'] }]
  );
  assert.equal(waiting(), false);
});

test('an unsent change is sent as soon as the account is reached again, once', async () => {
  const { mirror, client, local, waiting } = await setup({
    local: ['a'],
    remote: ['a'],
    joined: true,
  });
  client.failSetAccountData = true;
  local.edit(['a', 'b']);
  await settle();

  client.failSetAccountData = false;
  mirror.retry();
  await settle();
  assert.equal(client.setAccountDataCalls.length, 1);
  assert.equal(waiting(), false);

  // With nothing unsent there is nothing to send.
  mirror.retry();
  await settle();
  assert.equal(client.setAccountDataCalls.length, 1);
});

test('an unsent change is tried again after a while, each time later, until it is sent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mirror, client, local, waiting } = await setup({
    local: ['a'],
    remote: ['a'],
    joined: true,
  });
  let tries = 0;
  Object.defineProperty(client, 'failSetAccountData', {
    get: () => {
      tries += 1;
      return tries < 4;
    },
  });

  local.edit(['a', 'b']);
  await settle();
  assert.equal(tries, 1);
  t.mock.timers.tick(4_999);
  await settle();
  assert.equal(tries, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(tries, 2);
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(tries, 2);
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(tries, 3);
  assert.equal(waiting(), true);
  t.mock.timers.tick(20_000);
  await settle();
  assert.equal(tries, 4);
  assert.equal(waiting(), false);
  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['a', 'b'] } },
  ]);

  t.mock.timers.tick(60 * 60_000);
  await settle();
  assert.equal(tries, 4);
  mirror.dispose();
});

test('a mirror that is gone sends nothing more', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mirror, client, local, waiting } = await setup({
    local: ['a'],
    remote: ['a'],
    joined: true,
  });
  client.failSetAccountData = true;
  local.edit(['a', 'b']);
  // It goes while the push is still under way.
  mirror.dispose();
  await settle();
  client.failSetAccountData = false;
  t.mock.timers.tick(60 * 60_000);
  await settle();

  assert.equal(client.setAccountDataCalls.length, 0);
  assert.equal(waiting(), true);
});

test('leaving and joining end the record of an unsent change', async () => {
  const left = await setup({ local: ['a'], remote: ['a'], joined: true });
  left.client.failSetAccountData = true;
  left.local.edit(['a', 'b']);
  await settle();
  left.mirror.leave('current');
  assert.equal(left.waiting(), false);
  left.client.failSetAccountData = false;
  left.mirror.retry();
  await settle();
  assert.equal(left.client.setAccountDataCalls.length, 0);

  await left.mirror.join('remote');
  await settle();
  assert.deepEqual(left.local.read(), ['a']);
  assert.equal(left.waiting(), false);
  assert.equal(left.client.setAccountDataCalls.length, 0);
});

['{', 'null', '7', '{"base":["b"]}', '{"base":3,"local":["a"]}'].forEach((damaged) => {
  test(`a damaged record of an unsent change (${damaged}) stops nothing`, async () => {
    const { mirror, client, local } = await setup({
      local: ['a'],
      remote: ['a', 'b'],
      joined: true,
      stored: [[WAITING_KEY, damaged]],
    });
    await settle();
    assert.equal(mirror.status, 'synced');
    // Nothing the account has is taken out for it.
    assert.deepEqual(local.read(), ['a', 'b']);
    assert.equal(client.setAccountDataCalls.length, 0);
    client.emitAccountData(REMOTE_TYPE, { ids: ['a'] });
    assert.deepEqual(local.read(), ['a']);
  });
});

test('two tabs: one that is behind takes nothing out', async () => {
  const first = await setup({ local: ['a'], remote: ['a'], joined: true });
  first.client.failSetAccountData = true;
  first.local.edit(['a', 'mine']);
  await settle();
  // The other tab shows the change already, and hears of what follows only
  // through the account: the storage's event comes later.
  const second = await setup({
    local: ['a', 'mine'],
    remote: ['a'],
    stored: [...storage],
    reachable: false,
  });
  await settle();

  first.client.emitAccountData(REMOTE_TYPE, { ids: ['a', 'theirs'] });
  assert.deepEqual(first.local.read(), ['a', 'theirs', 'mine']);
  second.client.failSetAccountData = false;
  second.client.emitAccountData(REMOTE_TYPE, { ids: ['a', 'theirs'] });
  await settle();

  assert.deepEqual(second.local.read(), ['a', 'theirs', 'mine']);
  assert.deepEqual(second.client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['a', 'theirs', 'mine'] } },
  ]);
  assert.equal(second.waiting(), false);
  first.mirror.dispose();
  second.mirror.dispose();
});

test('two tabs: a change made in the other one while a push is under way stays recorded', async () => {
  const { client, local, waiting } = await setup({ local: ['a'], remote: ['a'], joined: true });
  client.held = [];
  local.edit(['a', 'b']);
  const theirs = JSON.stringify({ base: ['a'], local: ['a', 'b', 'c'] });
  storage.set(WAITING_KEY, theirs);
  client.held.forEach((answer) => answer());
  await settle();

  assert.equal(client.setAccountDataCalls.length, 1);
  assert.equal(waiting(), true);
  assert.equal(storage.get(WAITING_KEY), theirs);
});

test('two tabs: a change made in one that is behind is added to what waits', async () => {
  const { client, local } = await setup({
    local: ['a'],
    remote: ['a'],
    joined: true,
    stored: [[WAITING_KEY, JSON.stringify({ base: ['a'], local: ['a', 'theirs'] })]],
    reachable: false,
  });
  // The start showed what waits; then this tab falls behind another one.
  assert.deepEqual(local.read(), ['a', 'theirs']);
  await settle();
  storage.set(WAITING_KEY, JSON.stringify({ base: ['a'], local: ['a', 'theirs', 'more'] }));
  client.failSetAccountData = false;
  local.edit(['theirs', 'mine']);
  await settle();

  assert.deepEqual(local.read(), ['theirs', 'more', 'mine']);
  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['theirs', 'more', 'mine'] } },
  ]);
});

[true, false].forEach((edits) => {
  test(`an unsent change outlives the picture it was made to${
    edits ? ', also with a change before the gate' : ''
  }`, async () => {
    // The picture's own key is gone at the next start; the record is not.
    const { client, local, waiting } = await setup({
      local: [],
      remote: ['a', 'b', 'theirs'],
      joined: true,
      ready: false,
      stored: [[WAITING_KEY, JSON.stringify({ base: ['a', 'b'], local: ['b', 'mine'] })]],
    });
    if (edits) local.edit(['later']);
    client.firstSync();
    await settle();

    const all = ['b', 'theirs', 'mine', ...(edits ? ['later'] : [])];
    assert.deepEqual(local.read(), all);
    assert.deepEqual(client.setAccountDataCalls, [{ type: REMOTE_TYPE, content: { ids: all } }]);
    assert.equal(waiting(), false);
  });
});

test('a storage that takes nothing keeps an unsent change for this run', async (t) => {
  const { mirror, client, local } = await setup({ local: ['a'], remote: ['a'], joined: true });
  const { localStorage } = globals as { localStorage: { setItem: unknown } };
  const { setItem } = localStorage;
  t.after(() => {
    localStorage.setItem = setItem;
  });
  localStorage.setItem = () => {
    throw new Error('full');
  };
  client.failSetAccountData = true;
  local.edit(['a', 'b']);
  await settle();
  client.emitAccountData(REMOTE_TYPE, { ids: ['a', 'c'] });
  await settle();
  assert.deepEqual(local.read(), ['a', 'c', 'b']);

  client.failSetAccountData = false;
  mirror.retry();
  await settle();
  assert.deepEqual(client.setAccountDataCalls, [
    { type: REMOTE_TYPE, content: { ids: ['a', 'c', 'b'] } },
  ]);
});

test('hidden media: a change made without a connection is sent at the next start', async () => {
  storage.clear();
  const { AccountDataMirror, backendAccountDataSource } = await loadMirror();
  const { makeHiddenMediaAtom, makeHiddenMediaMirrorConfig } = await loadHiddenMedia();
  const { createStore } = await import('jotai');
  const type = 'chat.dirac.hidden_media';

  storage.set(`hiddenMedia${USER_ID}`, JSON.stringify(['user:@bob:test', 'room:!a:test']));
  storage.set(`hiddenMediaSyncJoined${USER_ID}`, 'true');
  /** One run of the app, on what the runs before it stored. */
  const run = (content: unknown, reachable: boolean) => {
    const client = new FakeAccountData();
    client.failSetAccountData = !reachable;
    client.accountData.set(type, content);
    const store = createStore();
    const hiddenMediaAtom = makeHiddenMediaAtom(USER_ID);
    const mirror = new AccountDataMirror(
      backendAccountDataSource({ data: { [type]: client.stream(type) }, setData: client.setData }),
      makeHiddenMediaMirrorConfig({
        userId: USER_ID,
        store,
        hiddenMediaAtom,
        setSyncEnabled: () => undefined,
      }),
      { syncEnabled: true }
    );
    return { client, store, hiddenMediaAtom, mirror };
  };

  const first = run({ user_ids: ['@bob:test'], room_ids: ['!a:test'] }, false);
  first.store.set(first.hiddenMediaAtom, { type: 'HIDE', key: 'user:@carol:test' });
  first.store.set(first.hiddenMediaAtom, { type: 'SHOW', key: 'room:!a:test' });
  await settle();
  first.mirror.dispose();

  // Another device hid Dave's meanwhile.
  const next = run({ user_ids: ['@bob:test', '@dave:test'], room_ids: ['!a:test'] }, true);
  await settle();
  assert.deepEqual(
    [...next.store.get(next.hiddenMediaAtom)],
    ['user:@bob:test', 'user:@dave:test', 'user:@carol:test']
  );
  assert.deepEqual(next.client.setAccountDataCalls, [
    { type, content: { user_ids: ['@bob:test', '@dave:test', '@carol:test'], room_ids: [] } },
  ]);
  assert.equal(storage.has(`hiddenMediaSyncWaiting${USER_ID}`), false);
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
    mirror,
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

test('hidden media: lists lost while a change was unsent come back with it, and it is sent', async (t) => {
  const { client, read, hide, otherTab } = await setupHiddenMedia(t);
  client.failSetAccountData = true;
  hide('user:@carol:test');
  await settle();
  otherTab(HIDDEN_KEY, null);
  // Another device hides a person and shows the room again meanwhile.
  client.emitAccountData(HIDDEN_TYPE, { user_ids: ['@bob:test', '@dave:test'], room_ids: [] });
  client.failSetAccountData = false;
  await settle();
  assert.equal(client.setAccountDataCalls.length, 0);

  t.mock.timers.tick(1000);
  await settle();
  const all = ['@bob:test', '@dave:test', '@carol:test'];
  assert.deepEqual(client.setAccountDataCalls, [
    { type: HIDDEN_TYPE, content: { user_ids: all, room_ids: [] } },
  ]);
  assert.deepEqual(
    read(),
    all.map((id) => `user:${id}`)
  );

  t.mock.timers.tick(60 * 60_000);
  await settle();
  assert.equal(client.setAccountDataCalls.length, 1);
  assert.equal(storage.has(`hiddenMediaSyncWaiting${USER_ID}`), false);
});

test('hidden media: lists lost while a change is under way are not pushed after it', async (t) => {
  const { client, read, hide, otherTab } = await setupHiddenMedia(t);
  client.held = [];
  client.echoOnSet = false;
  hide('user:@carol:test');
  // Another device's change is still to be joined with it when the lists go.
  client.emitAccountData(HIDDEN_TYPE, { user_ids: ['@bob:test', '@dave:test'], room_ids: [] });
  otherTab(HIDDEN_KEY, null);
  client.held.forEach((answer) => answer());
  client.held = undefined;
  await settle();
  const first = { user_ids: ['@bob:test', '@carol:test'], room_ids: ['!a:test'] };
  assert.deepEqual(client.setAccountDataCalls, [{ type: HIDDEN_TYPE, content: first }]);

  t.mock.timers.tick(5000);
  await settle();
  const all = ['@bob:test', '@dave:test', '@carol:test'];
  assert.deepEqual(
    client.setAccountDataCalls.slice(1).map((call) => call.content),
    [{ user_ids: all, room_ids: [] }]
  );
  assert.deepEqual(
    read(),
    all.map((id) => `user:${id}`)
  );
});

test('hidden media: a storage cleared while a change was unsent leaves the account alone', async (t) => {
  const { mirror, client, read, hide, clearInOtherTab } = await setupHiddenMedia(t);
  client.failSetAccountData = true;
  hide('user:@carol:test');
  await settle();
  const before = read();
  clearInOtherTab();
  client.failSetAccountData = false;

  // Every way a push starts: the timer, the connection, the account, the user.
  t.mock.timers.tick(60 * 60_000);
  mirror.retry();
  client.emitAccountData(HIDDEN_TYPE, { user_ids: ['@bob:test'], room_ids: ['!a:test'] });
  await settle();
  assert.deepEqual(read(), before, 'what is shown stays');
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.equal(storage.size, 0, 'nothing is written back');
  hide('user:@dave:test');
  await settle();
  assert.equal(client.setAccountDataCalls.length, 0);
  assert.deepEqual([...storage.keys()], [HIDDEN_KEY]);
});

test('hidden media: an account removed key by key with a change unsent is not written again', async (t) => {
  const { mirror, client, hide, otherTab } = await setupHiddenMedia(t);
  client.failSetAccountData = true;
  hide('user:@carol:test');
  await settle();
  client.failSetAccountData = false;
  otherTab(HIDDEN_KEY, null);
  mirror.retry();
  otherTab(`hiddenMediaSyncWaiting${USER_ID}`, null);
  otherTab(`hiddenMediaSyncJoined${USER_ID}`, null);
  t.mock.timers.tick(60 * 60_000);
  mirror.retry();
  await settle();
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
