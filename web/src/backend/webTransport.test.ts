/* eslint-disable max-classes-per-file */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { WebTransport } from './webTransport';
import type { AccountSummary, Down, Up } from './protocol.gen';

/** Stands in for the browser's shared workers, keeping what each is sent. */
class FakeSharedWorker {
  static made = new Map<string, FakeSharedWorker>();

  port: { sent: unknown[]; onmessage: ((event: { data: unknown }) => void) | null } & {
    postMessage(message: unknown): void;
    close(): void;
  };

  onerror: ((event?: { message: string }) => void) | null = null;

  url: string;

  constructor(url: URL | string, options: { name: string }) {
    this.url = String(url);
    const sent: unknown[] = [];
    this.port = {
      sent,
      onmessage: null,
      postMessage: (message) => sent.push(message),
      close: () => undefined,
    };
    FakeSharedWorker.made.set(options.name, this);
  }
}
Object.assign(globalThis, { SharedWorker: FakeSharedWorker });

const row = (summary: Partial<AccountSummary>): AccountSummary =>
  ({
    sync: 'idle',
    order: 0,
    unread: { notifications: 0, highlights: 0, rooms: 0 },
    ...summary,
  } as AccountSummary);

const ME = '@me:example.org';
/** The account's own slot. */
const retained = row({ account: ME, slot: 'one', phase: 'ready', userId: ME });
/** A slot whose login switched to it: blank, but its worker still names the user. */
const leftover = row({ account: 'pending:two', slot: 'two', phase: 'pending', userId: ME });

const hubSays = (message: Down) => {
  const hub = FakeSharedWorker.made.get('dirac-hub');
  assert.ok(hub?.port.onmessage, 'the transport talks to the hub');
  hub.port.onmessage({ data: message });
};

const logout: Up = { t: 'req', id: 7, method: 'auth.logout', params: {}, account: ME };

const sentTo = (worker: string) =>
  (FakeSharedWorker.made.get(worker)?.port.sent ?? []).filter(
    (m) => (m as { t?: string }).t === 'req'
  );

(
  [
    ['the account first', [retained, leftover]],
    ['the leftover first', [leftover, retained]],
  ] as const
).forEach(([name, rows]) => {
  test(`a request for a user goes to the account's own slot, ${name}`, () => {
    FakeSharedWorker.made.clear();
    const transport = new WebTransport();
    hubSays({ t: 'snap', sub: 0, data: [...rows] } as Down);
    transport.send(logout);
    assert.deepEqual(sentTo('dirac-account-one'), [logout]);
    assert.deepEqual(sentTo('dirac-account-two'), []);
  });

  test(`a request for a user goes to the account's own slot, ${name}, in diffs`, () => {
    FakeSharedWorker.made.clear();
    const transport = new WebTransport();
    hubSays({ t: 'snap', sub: 0, data: [] } as Down);
    rows.forEach((value) => hubSays({ t: 'diff', sub: 0, ops: [{ op: 'upsert', value }] } as Down));
    transport.send(logout);
    assert.deepEqual(sentTo('dirac-account-one'), [logout]);
    assert.deepEqual(sentTo('dirac-account-two'), []);
  });
});

test('a tab that lets go of the workers during a call releases its hold', () => {
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  transport.hold(true);
  transport.close();
  const holds = (FakeSharedWorker.made.get('dirac-hub')?.port.sent ?? [])
    .map((m) => (m as { t?: string }).t)
    .filter((t) => t === 'hold' || t === 'release');
  assert.deepEqual(holds, ['hold', 'release']);
});

test('a request given up before the accounts are known is never sent', () => {
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  const heard: Down[] = [];
  transport.onMessage = (down) => heard.push(down);
  transport.send(logout);
  transport.forget(logout.id);
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  assert.deepEqual(sentTo('dirac-account-one'), []);
  assert.deepEqual(heard, []);
});

test('a stream closed before the accounts are known is never opened', () => {
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  const sub = (id: number): Up => ({ t: 'sub', id, account: ME, stream: 'room', params: {} });
  transport.send(sub(40));
  transport.send({ t: 'unsub', id: 40 });
  transport.send(sub(41));
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  const subs = (FakeSharedWorker.made.get('dirac-account-one')?.port.sent ?? []).filter(
    (m) => (m as { t?: string }).t === 'sub'
  );
  assert.deepEqual(
    subs.map((m) => (m as { id: number }).id),
    [41]
  );
});

test('a tab that lets go settles what waited for the accounts to be known', () => {
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  const heard: Down[] = [];
  transport.onMessage = (down) => heard.push(down);
  transport.send(logout);
  transport.close();
  assert.deepEqual(
    heard.map((down) => (down.t === 'res' ? [down.id, down.ok] : down.t)),
    [[logout.id, false]]
  );
});

/** The window's `beforeunload` listeners, as the transport sets them. */
const unloadListeners = new Set<(event: unknown) => void>();
Object.assign(globalThis, {
  addEventListener: (type: string, listener: (event: unknown) => void) => {
    if (type === 'beforeunload') unloadListeners.add(listener);
  },
  removeEventListener: (type: string, listener: (event: unknown) => void) => {
    if (type === 'beforeunload') unloadListeners.delete(listener);
  },
});

/** Whether closing the tab now asks the user to stay. */
const asksToStay = () => {
  let asked = false;
  const event = {
    preventDefault: () => {
      asked = true;
    },
    returnValue: undefined as unknown,
  };
  unloadListeners.forEach((listener) => listener(event));
  return asked;
};

const accountSays = (message: unknown) => {
  const account = FakeSharedWorker.made.get('dirac-account-one');
  assert.ok(account?.port.onmessage, 'the transport talks to the account');
  account.port.onmessage({ data: message });
};

test('the last tab of a worker renewing its session asks the user to stay until it is stored', () => {
  FakeSharedWorker.made.clear();
  unloadListeners.clear();
  const transport = new WebTransport();
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  transport.send(logout);
  assert.equal(asksToStay(), false);

  // Another tab keeps the worker alive: closing this one ends nothing.
  accountSays({ t: 'renewing', on: true, tabs: 2 });
  assert.equal(asksToStay(), false);
  // That tab closed: this one is the last.
  accountSays({ t: 'renewing', on: true, tabs: 1 });
  assert.equal(asksToStay(), true);
  // Stored.
  accountSays({ t: 'renewing', on: false, tabs: 1 });
  assert.equal(asksToStay(), false);
  assert.equal(unloadListeners.size, 0);

  // A tab that lets go of the workers stops asking.
  accountSays({ t: 'renewing', on: true, tabs: 1 });
  assert.equal(asksToStay(), true);
  transport.close();
  assert.equal(asksToStay(), false);
  assert.equal(unloadListeners.size, 0);
});

/** Stands in for an index worker, keeping what it is sent. */
class FakeIndexWorker {
  static made = [] as FakeIndexWorker[];

  onmessage: ((event: { data: unknown }) => void) | null = null;

  onerror: (() => void) | null = null;

  sent: unknown[] = [];

  terminated = false;

  url: string;

  constructor(url: URL | string) {
    this.url = String(url);
    FakeIndexWorker.made.push(this);
  }

  postMessage(message: unknown) {
    this.sent.push(message);
  }

  terminate() {
    this.terminated = true;
  }

  say(data: {
    t: string;
    on?: boolean;
    busy?: boolean;
    since?: number;
    script?: string;
    protocol?: number;
  }) {
    this.onmessage?.({ data });
  }
}

const INDEX_LOCK = 'dirac-index-one';
const START_MS = 120_000;
const STUCK_MS = 10_000;
const BUSY_MS = 120_000;
const RETRY_MS = 10_000;

const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const live = () => FakeIndexWorker.made.filter((worker) => !worker.terminated);

/**
 * Tabs of one account, with index workers and Web Locks that grant each
 * lock to one holder at a time, in the order asked.
 */
function indexFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  const held = new Set<string>();
  const pending = new Map<string, Array<() => void>>();
  const grant = (name: string) => {
    if (!held.has(name)) pending.get(name)?.shift()?.();
  };
  const oldWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const oldLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: FakeIndexWorker });
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: LockOptions | (() => unknown), callback?: () => unknown) =>
        new Promise<void>((resolve, reject) => {
          const run = typeof options === 'function' ? options : callback;
          const signal = typeof options === 'function' ? undefined : options.signal;
          const queue = pending.get(name) ?? [];
          pending.set(name, queue);
          let cancel: () => void;
          const take = () => {
            signal?.removeEventListener('abort', cancel);
            held.add(name);
            Promise.resolve()
              .then(run)
              .then(() => resolve(), reject)
              .finally(() => {
                held.delete(name);
                grant(name);
              });
          };
          cancel = () => {
            const index = queue.indexOf(take);
            if (index < 0) return;
            queue.splice(index, 1);
            reject(signal?.reason);
          };
          queue.push(take);
          signal?.addEventListener('abort', cancel, { once: true });
          grant(name);
        }),
    },
  });
  FakeSharedWorker.made.clear();
  FakeIndexWorker.made = [];
  const tabs: WebTransport[] = [];
  t.after(() => {
    tabs.forEach((tab) => tab.close());
    if (oldWorker) Object.defineProperty(globalThis, 'Worker', oldWorker);
    else Reflect.deleteProperty(globalThis, 'Worker');
    if (oldLocks) Object.defineProperty(navigator, 'locks', oldLocks);
    else Reflect.deleteProperty(navigator, 'locks');
  });
  const tab = () => {
    const transport = new WebTransport();
    tabs.push(transport);
    const hub = FakeSharedWorker.made.get('dirac-hub')?.port;
    assert.ok(hub?.onmessage);
    const roster = (data: Down) => hub.onmessage?.({ data });
    roster({ t: 'snap', sub: 0, data: [retained] } as Down);
    const account = FakeSharedWorker.made.get('dirac-account-one')?.port;
    assert.ok(account?.onmessage);
    // What the account's worker tells this tab.
    const control = (type: string) => account.onmessage?.({ data: { t: type } });
    // What this tab told the account's worker of its index.
    const told = () =>
      account.sent
        .map((message) => (message as { t?: string }).t)
        .filter((type) => type?.startsWith('index'));
    return { transport, roster, control, told };
  };
  return { tab, held, pending: () => pending.get(INDEX_LOCK)?.length ?? 0 };
}

/** Moves the clock on by `ms`, one heartbeat step at a time. */
const wait = async (t: TestContext, ms: number) => {
  for (let passed = 0; passed < ms; ) {
    const step = Math.min(5_000, ms - passed);
    t.mock.timers.tick(step);
    passed += step;
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }
};

test('an index worker that is still starting is not ended, nor started again', async (t) => {
  const { tab } = indexFixture(t);
  const one = tab();
  await flush();
  assert.equal(FakeIndexWorker.made.length, 1);
  const [worker] = FakeIndexWorker.made;
  // Its script still downloads: it says nothing for far longer than a
  // worker that runs may.
  await wait(t, START_MS - 2_000);
  assert.equal(worker.terminated, false);
  assert.equal(FakeIndexWorker.made.length, 1);
  assert.deepEqual(one.told(), ['index']);
  // Its first word: it loads the index's code, which is a phase of work.
  worker.say({ t: 'busy', on: true, since: Date.now() });
  await wait(t, BUSY_MS - 2_000);
  assert.equal(worker.terminated, false);
  worker.say({ t: 'busy', on: false });
  worker.say({ t: 'pong', busy: false });
  await wait(t, STUCK_MS - 2_000);
  assert.equal(worker.terminated, false);
  assert.equal(FakeIndexWorker.made.length, 1);
  assert.deepEqual(one.told(), ['index']);
});

test('after its first word, an index worker silent past the usual limit is replaced', async (t) => {
  const { tab } = indexFixture(t);
  const one = tab();
  await flush();
  const [worker] = FakeIndexWorker.made;
  await wait(t, 30_000);
  worker.say({ t: 'pong', busy: false });
  await wait(t, STUCK_MS - 1_000);
  assert.equal(worker.terminated, false);
  await wait(t, 3_000);
  assert.equal(worker.terminated, true);
  assert.equal(FakeIndexWorker.made.length, 2);
  assert.deepEqual(one.told(), ['index', 'index-lost', 'index']);
});

test('after its first word, an index worker busy past the busy limit is replaced', async (t) => {
  const { tab } = indexFixture(t);
  tab();
  await flush();
  const [worker] = FakeIndexWorker.made;
  await wait(t, 30_000);
  worker.say({ t: 'busy', on: true, since: Date.now() });
  // Answering its pings all along does not keep it.
  for (let passed = 0; passed < BUSY_MS - 2_000; passed += 2_000) {
    worker.say({ t: 'pong', busy: true });
    // eslint-disable-next-line no-await-in-loop
    await wait(t, 2_000);
  }
  assert.equal(worker.terminated, false);
  worker.say({ t: 'pong', busy: true });
  await wait(t, 4_000);
  assert.equal(worker.terminated, true);
  assert.equal(FakeIndexWorker.made.length, 2);
});

test('silent index workers are replaced at the start-up limit, then with backoff', async (t) => {
  const { tab, held } = indexFixture(t);
  const one = tab();
  await flush();
  // Each is replaced in turn, and the last says the index failed.
  for (let made = 1; made <= 4; made += 1) {
    assert.equal(FakeIndexWorker.made.length, made);
    // eslint-disable-next-line no-await-in-loop
    await wait(t, START_MS - 1_000);
    assert.equal(FakeIndexWorker.made[made - 1].terminated, false);
    // eslint-disable-next-line no-await-in-loop
    await wait(t, 3_000);
    assert.equal(FakeIndexWorker.made[made - 1].terminated, true);
  }
  await wait(t, RETRY_MS - 1_000);
  assert.equal(FakeIndexWorker.made.length, 4);
  assert.deepEqual(one.told(), [
    'index',
    'index-lost',
    'index',
    'index-lost',
    'index',
    'index-lost',
    'index',
    'index-failed',
  ]);
  assert.equal(held.has(INDEX_LOCK), false);
  await wait(t, 1_000);
  assert.equal(FakeIndexWorker.made.length, 5);
  FakeIndexWorker.made[4].onerror?.();
  await wait(t, 2 * RETRY_MS - 1_000);
  assert.equal(FakeIndexWorker.made.length, 5);
  await wait(t, 1_000);
  assert.equal(FakeIndexWorker.made.length, 6);
});

test('a broken index worker is replaced at once, also while it starts', async (t) => {
  const { tab } = indexFixture(t);
  const one = tab();
  await flush();
  FakeIndexWorker.made[0].onerror?.();
  await flush();
  assert.equal(FakeIndexWorker.made[0].terminated, true);
  assert.equal(FakeIndexWorker.made.length, 2);
  assert.deepEqual(one.told(), ['index', 'index-lost', 'index']);
});

test('signing out while the index worker starts leaves no worker and no lock', async (t) => {
  const { tab, held, pending } = indexFixture(t);
  const one = tab();
  await flush();
  const [worker] = FakeIndexWorker.made;
  await wait(t, 8_000);
  one.roster({ t: 'diff', sub: 0, ops: [{ op: 'remove', key: ME }] } as Down);
  // The account's worker could not reach the index in time to delete it,
  // and tells the tabs to let it go.
  one.control('index-let-go');
  await flush();
  assert.equal(worker.terminated, true);
  assert.equal(held.has(INDEX_LOCK), false);
  assert.equal(pending(), 0);
  await wait(t, START_MS * 2);
  assert.equal(FakeIndexWorker.made.length, 1);
  assert.deepEqual(one.told(), ['index']);
});

test('signing out while the index worker starts, in two tabs, ends it and starts no loop', async (t) => {
  const { tab, held, pending } = indexFixture(t);
  const one = tab();
  const two = tab();
  await flush();
  assert.equal(FakeIndexWorker.made.length, 1);
  assert.equal(pending(), 1);
  await wait(t, 8_000);
  one.roster({ t: 'diff', sub: 0, ops: [{ op: 'remove', key: ME }] } as Down);
  two.roster({ t: 'diff', sub: 0, ops: [{ op: 'remove', key: ME }] } as Down);
  one.control('index-let-go');
  two.control('index-let-go');
  await flush();
  assert.equal(FakeIndexWorker.made[0].terminated, true);
  assert.deepEqual(one.told(), ['index']);
  assert.deepEqual(two.told(), []);
  await wait(t, START_MS * 2);
  assert.equal(FakeIndexWorker.made.length, 1);
  assert.deepEqual(live(), []);
  assert.equal(held.has(INDEX_LOCK), false);
  assert.equal(pending(), 0);
});

test('an index worker that answers the end of its account while it starts ends', async (t) => {
  const { tab, held, pending } = indexFixture(t);
  const one = tab();
  await flush();
  const [worker] = FakeIndexWorker.made;
  await wait(t, 8_000);
  one.roster({ t: 'diff', sub: 0, ops: [{ op: 'remove', key: ME }] } as Down);
  // It started in time to be asked to delete the index, and then saw the
  // account's worker end.
  worker.say({ t: 'busy', on: true, since: Date.now() });
  worker.say({ t: 'answered' });
  worker.say({ t: 'ended' });
  await flush();
  assert.equal(worker.terminated, true);
  assert.equal(held.has(INDEX_LOCK), false);
  assert.equal(pending(), 0);
  await wait(t, START_MS * 2);
  assert.equal(FakeIndexWorker.made.length, 1);
});

test('after a reset, the tab that waits for the index takes it once its owner closes', async (t) => {
  const { tab, held, pending } = indexFixture(t);
  // The first tab's workers never start, and it gives the index up.
  const first = tab();
  await flush();
  for (let passed = 0; passed < 10 * START_MS && first.told().slice(-1)[0] !== 'index-failed'; ) {
    passed += 1_000;
    // eslint-disable-next-line no-await-in-loop
    await wait(t, 1_000);
  }
  assert.deepEqual(first.told().slice(-1), ['index-failed']);
  assert.equal(held.has(INDEX_LOCK), false);
  // A second tab takes the index, and the first closes.
  const second = tab();
  await flush();
  assert.deepEqual(second.told(), ['index']);
  assert.equal(live().length, 1);
  first.transport.close();
  // A third tab waits for it.
  const third = tab();
  await flush();
  assert.equal(pending(), 1);
  assert.deepEqual(third.told(), []);
  // The index is made again: the account's worker tells every tab, the
  // waiting one first.
  third.control('index-wanted');
  second.control('index-wanted');
  await flush();
  await flush();
  // The tab that ran it closes.
  second.transport.close();
  await flush();
  await flush();
  assert.deepEqual(third.told(), ['index']);
  assert.equal(held.has(INDEX_LOCK), true);
  assert.equal(live().length, 1);
});

const NEWER = 'https://dirac.example/assets/worker-newer.js';

test('a tab moves to the workers of a newer build that speaks its protocol, and goes on', () => {
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  const heard: Down[] = [];
  let reattached = 0;
  transport.onMessage = (down) => heard.push(down);
  transport.onReattached = () => {
    reattached += 1;
  };
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  const oldHub = FakeSharedWorker.made.get('dirac-hub')!;
  const oldAccount = FakeSharedWorker.made.get('dirac-account-one')!;
  transport.send({ t: 'sub', id: 3, stream: 'rooms', params: {}, account: ME } as Up);
  transport.send(logout);
  accountSays({ t: 'updated', script: NEWER });

  const hub = FakeSharedWorker.made.get('dirac-hub')!;
  const account = FakeSharedWorker.made.get('dirac-account-one')!;
  assert.notEqual(hub, oldHub);
  assert.notEqual(account, oldAccount);
  assert.equal(hub.url, NEWER);
  assert.equal(account.url, NEWER);
  assert.equal(reattached, 1);
  // The stream is not ended: the client opens it again. The request the old
  // worker never answered may or may not have been done.
  assert.deepEqual(
    heard.map((down) =>
      down.t === 'res' ? [down.id, down.ok, !down.ok && down.error.code] : down.t
    ),
    [[logout.id, false, 'network']]
  );
  assert.ok(
    hub.port.sent.some((m) => (m as { stream?: string }).stream === 'accounts'),
    'the tab follows the account list on the newer hub'
  );
  // The old workers are no longer heard; the new ones are.
  oldAccount.port.onmessage?.({ data: { t: 'updated', script: NEWER } });
  assert.equal(reattached, 1);
  const again: Up = { ...logout, id: 8 } as Up;
  transport.send(again);
  assert.deepEqual(sentTo('dirac-account-one'), [again]);
});

test('a move asks reads and repeatable writes again, with their files, and gives up only the rest', async () => {
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  const heard: Down[] = [];
  transport.onMessage = (down) => heard.push(down);
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  const file = await transport.stage(ME, new Blob(['the bytes']));
  const read: Up = {
    t: 'req',
    id: 20,
    method: 'room.via',
    params: { roomId: '!r:b' },
    account: ME,
  };
  const upload: Up = {
    t: 'req',
    id: 21,
    method: 'timeline.sendAttachment',
    params: { roomId: '!r:b', file, txnId: 'tab-1' },
    account: ME,
  } as Up;
  const once: Up = {
    t: 'req',
    id: 22,
    method: 'room.create',
    params: { request: {} },
    account: ME,
  };
  const unnamed: Up = {
    t: 'req',
    id: 23,
    method: 'timeline.send',
    params: { roomId: '!r:b' },
    account: ME,
  } as Up;
  [read, upload, once, unnamed].forEach((up) => transport.send(up));
  accountSays({ t: 'updated', script: NEWER });

  // The writes that cannot be done twice fail at once, saying so.
  assert.deepEqual(
    heard.map((down) => (down.t === 'res' && !down.ok ? [down.id, down.error.code] : down.t)),
    [
      [once.id, 'network'],
      [unnamed.id, 'network'],
    ]
  );
  const said = heard[0] as Extract<Down, { t: 'res'; ok: false }>;
  assert.match(
    said.error.message,
    /updated in another tab.*Check whether your last action succeeded/
  );

  // The others go to the new worker once the file is there again, under
  // their own IDs, after it.
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  const account = FakeSharedWorker.made.get('dirac-account-one')!;
  assert.equal(account.url, NEWER);
  const order = account.port.sent
    .map((m) => m as { t?: string; id?: unknown; data?: ArrayBuffer })
    .filter((m) => m.t === 'file' || m.t === 'req')
    .map((m) => (m.t === 'file' ? `file ${String(m.id)}` : `req ${String(m.id)}`));
  assert.deepEqual(order, [`file ${file.id}`, `req ${read.id}`, `req ${upload.id}`]);
  const restaged = account.port.sent.find((m) => (m as { t?: string }).t === 'file') as {
    data: ArrayBuffer;
  };
  assert.equal(new TextDecoder().decode(restaged.data), 'the bytes');

  // Their answers come from the new worker, and settle them.
  account.port.onmessage?.({ data: { t: 'res', id: read.id, ok: true, result: ['b'] } });
  account.port.onmessage?.({
    data: { t: 'res', id: upload.id, ok: true, result: { txnId: 'tab-1', already: true } },
  });
  assert.deepEqual(
    heard.slice(2).map((down) => (down.t === 'res' ? [down.id, down.ok] : down.t)),
    [
      [read.id, true],
      [upload.id, true],
    ]
  );

  // Answered, the file is no longer kept: a later move stages nothing.
  accountSays({ t: 'updated', script: `${NEWER}?again` });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  const later = FakeSharedWorker.made.get('dirac-account-one')!;
  assert.deepEqual(
    later.port.sent.filter(
      (m) => (m as { t?: string }).t === 'file' || (m as { t?: string }).t === 'req'
    ),
    []
  );
});

test('without a newer script, the tab stops reaching the backend and keeps its streams', () => {
  FakeSharedWorker.made.clear();
  let updated = 0;
  const transport = new WebTransport({
    onUpdated: () => {
      updated += 1;
    },
  });
  const heard: Down[] = [];
  transport.onMessage = (down) => heard.push(down);
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  transport.send({ t: 'sub', id: 3, stream: 'rooms', params: {}, account: ME } as Up);
  transport.send(logout);
  accountSays({ t: 'updated' });
  assert.equal(updated, 1);
  assert.deepEqual(
    heard.map((down) => (down.t === 'res' ? [down.id, down.ok] : down.t)),
    [[logout.id, false]],
    'no stream ends: what it showed stays'
  );
});

test('a moved tab runs the index worker of the newer build once its account worker names it', async (t) => {
  const { tab } = indexFixture(t);
  const one = tab();
  await flush();
  const [own] = FakeIndexWorker.made;
  // Its index worker names its script, which the tab hands its account
  // worker; that is not yet a sign the index's code loads.
  own.say({ t: 'script', script: 'https://dirac.example/assets/indexWorker-own.js', protocol: 1 });
  const account = FakeSharedWorker.made.get('dirac-account-one')!;
  assert.ok(
    account.port.sent.some(
      (m) =>
        (m as { t?: string; script?: string }).t === 'index-script' &&
        (m as { script?: string }).script === 'https://dirac.example/assets/indexWorker-own.js'
    )
  );
  account.port.onmessage?.({ data: { t: 'updated', script: NEWER } });
  await flush();
  assert.equal(own.terminated, true, 'the index worker of the old build ends with the move');
  assert.equal(live().length, 0, 'no index worker of the old build starts again');
  const moved = FakeSharedWorker.made.get('dirac-account-one')!;
  assert.equal(moved.url, NEWER);
  moved.port.onmessage?.({
    data: { t: 'index-script', script: 'https://dirac.example/assets/indexWorker-newer.js' },
  });
  await flush();
  await flush();
  assert.deepEqual(
    live().map((worker) => worker.url),
    ['https://dirac.example/assets/indexWorker-newer.js']
  );
  one.transport.close();
});

/** Web Locks as the workers and this tab use them, for the locks a worker lives by. */
const lifeLocks = (t: TestContext) => {
  const before = Object.getOwnPropertyDescriptor(navigator, 'locks');
  const waiting = new Map<string, () => void>();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: unknown, granted?: () => void) => {
        if (name.startsWith('dirac-life-')) waiting.set(name, granted ?? (options as () => void));
        else (typeof options === 'function' ? options : granted)?.();
        return new Promise(() => {
          // Never settles.
        });
      },
    },
  });
  t.after(() => {
    if (before) Object.defineProperty(navigator, 'locks', before);
    else Reflect.deleteProperty(navigator, 'locks');
  });
  return { ends: (name: string) => waiting.get(`dirac-life-${name}`)?.() };
};

const subsOf = (worker: string) =>
  (FakeSharedWorker.made.get(worker)?.port.sent ?? []).filter(
    (m) => (m as { t?: string }).t === 'sub'
  );

test('a worker the browser ended is started again, and only what it fed opens anew', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { ends } = lifeLocks(t);
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  const heard: Down[] = [];
  const lost: number[][] = [];
  transport.onMessage = (down) => heard.push(down);
  transport.onStreamsLost = (subs) => lost.push(subs);
  transport.onReattached = () => assert.fail('the hub is still there');
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  accountSays({ t: 'alive', lock: 'dirac-life-one' });
  const hub = FakeSharedWorker.made.get('dirac-hub')!;
  const old = FakeSharedWorker.made.get('dirac-account-one')!;
  transport.send({ t: 'sub', id: 3, stream: 'rooms', params: {}, account: ME } as Up);
  transport.send({ t: 'sub', id: 4, stream: 'accounts', params: {} } as Up);
  const read = { t: 'req', id: 5, method: 'room.via', params: { roomId: '!r:b' }, account: ME };
  transport.send(read as Up);
  transport.send(logout);

  ends('one');
  assert.equal(FakeSharedWorker.made.get('dirac-account-one'), old, 'not at once');
  t.mock.timers.tick(1_000);
  const renewed = FakeSharedWorker.made.get('dirac-account-one')!;
  assert.notEqual(renewed, old);
  assert.equal(renewed.url, old.url);
  assert.equal(FakeSharedWorker.made.get('dirac-hub'), hub);
  assert.deepEqual(lost, [[3]]);
  // What may be done twice is asked again; of the rest nobody can say.
  assert.deepEqual(sentTo('dirac-account-one'), [read]);
  assert.deepEqual(
    heard.map((down) => (down.t === 'res' ? [down.id, down.ok] : down.t)),
    [[logout.id, false]]
  );
  transport.close();
});

test('the hub starts again as the accounts’ workers do, and lists the accounts anew', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { ends } = lifeLocks(t);
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  const lost: number[][] = [];
  transport.onStreamsLost = (subs) => lost.push(subs);
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  FakeSharedWorker.made.get('dirac-hub')!.port.onmessage?.({
    data: { t: 'alive', lock: 'dirac-life-hub' },
  });
  const account = FakeSharedWorker.made.get('dirac-account-one');
  transport.send({ t: 'sub', id: 4, stream: 'accounts', params: {} } as Up);
  ends('hub');
  t.mock.timers.tick(1_000);
  assert.deepEqual(lost, [[4]]);
  assert.equal(FakeSharedWorker.made.get('dirac-account-one'), account);
  assert.equal(subsOf('dirac-hub').length, 1, 'the tab’s own on the accounts');
  transport.close();
});

test('a new worker that never says it lives is asked for again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { ends } = lifeLocks(t);
  FakeSharedWorker.made.clear();
  const transport = new WebTransport({ onFatal: () => assert.fail('it may still start') });
  const lost: number[][] = [];
  transport.onStreamsLost = (subs) => {
    lost.push(subs);
    // As the client does: opened again under a new number.
    subs.forEach((id) =>
      transport.send({ t: 'sub', id: id + 1, stream: 'rooms', params: {}, account: ME } as Up)
    );
  };
  const made = () => FakeSharedWorker.made.get('dirac-account-one');
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  accountSays({ t: 'alive', lock: 'dirac-life-one' });
  transport.send({ t: 'sub', id: 3, stream: 'rooms', params: {}, account: ME } as Up);
  ends('one');
  t.mock.timers.tick(1_000);
  const second = made();
  t.mock.timers.tick(2_000);
  assert.equal(made(), second, 'given up only now');
  t.mock.timers.tick(1_000);
  const third = made();
  assert.notEqual(third, second);
  assert.deepEqual(lost, [[3], [4]]);
  t.mock.timers.tick(3_000);
  assert.equal(made(), third, 'the next one has longer');
  accountSays({ t: 'alive', lock: 'dirac-life-three' });
  t.mock.timers.tick(600_000);
  assert.equal(made(), third);
  transport.close();
});

test('a worker that is gone again and again is given up', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { ends } = lifeLocks(t);
  FakeSharedWorker.made.clear();
  const failed: string[] = [];
  const transport = new WebTransport({ onFatal: (worker) => failed.push(worker) });
  transport.onMessage = () => undefined;
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  [1, 2, 3, 4].forEach((time) => {
    assert.deepEqual(failed, [], `the start number ${time}`);
    accountSays({ t: 'alive', lock: `dirac-life-${time}` });
    ends(String(time));
    t.mock.timers.tick(1_000);
  });
  assert.deepEqual(failed, ['dirac-account-one']);
});

test('a tab that left a worker does not start it again once that one ends', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { ends } = lifeLocks(t);
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  transport.onStreamsLost = () => assert.fail('nothing was lost');
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  accountSays({ t: 'alive', lock: 'dirac-life-one' });
  accountSays({ t: 'updated', script: NEWER });
  const moved = FakeSharedWorker.made.get('dirac-account-one');
  ends('one');
  assert.equal(FakeSharedWorker.made.get('dirac-account-one'), moved);
  transport.close();
});

test('a worker whose script fails is started again, and given up as one that is gone is', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  lifeLocks(t);
  FakeSharedWorker.made.clear();
  const failed: string[] = [];
  let assets = 0;
  const transport = new WebTransport({
    onFatal: (worker) => failed.push(worker),
    onAssetLoadFailure: () => {
      assets += 1;
    },
  });
  transport.onMessage = () => undefined;
  const made = () => FakeSharedWorker.made.get('dirac-hub');
  [1, 2, 3].forEach((time) => {
    const before = made();
    before?.onerror?.();
    // Reported twice, it counts once.
    before?.onerror?.();
    t.mock.timers.tick(1_000);
    assert.notEqual(made(), before, `the start number ${time + 1}`);
    assert.equal(subsOf('dirac-hub').length, 1, 'the tab’s own on the accounts');
    assert.deepEqual([failed, assets], [[], 0]);
  });
  const last = made();
  last?.onerror?.();
  t.mock.timers.tick(600_000);
  assert.deepEqual([failed, assets], [['dirac-hub'], 1]);
  assert.equal(made(), last);
  transport.close();
});

test('a worker that fails and then starts is not asked for again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  lifeLocks(t);
  FakeSharedWorker.made.clear();
  const transport = new WebTransport({ onFatal: () => assert.fail('it started') });
  const hub = () => FakeSharedWorker.made.get('dirac-hub');
  hub()?.onerror?.();
  t.mock.timers.tick(1_000);
  const second = hub();
  second?.port.onmessage?.({ data: { t: 'alive', lock: 'dirac-life-hub' } });
  t.mock.timers.tick(600_000);
  assert.equal(hub(), second);
  transport.close();
});

test('an error of a worker that lives is left to its lock', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { ends } = lifeLocks(t);
  FakeSharedWorker.made.clear();
  const transport = new WebTransport({ onFatal: () => assert.fail('it runs') });
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  accountSays({ t: 'alive', lock: 'dirac-life-one' });
  const account = () => FakeSharedWorker.made.get('dirac-account-one');
  const old = account();
  old?.onerror?.();
  t.mock.timers.tick(10_000);
  assert.equal(account(), old);
  const told = () => old?.port.sent.filter((m) => (m as { t?: string }).t === 'broke').length;
  assert.equal(told(), 0);
  old?.onerror?.({ message: 'InternalError: too much recursion' });
  assert.equal(told(), 1, 'it may not know');
  assert.equal(account(), old);
  // It broke, and ends itself: started again, once.
  ends('one');
  t.mock.timers.tick(1_000);
  assert.notEqual(account(), old);
  transport.close();
});

/** An account's worker that has shown the app something, gone as often as it is started again. */
const spent = (
  t: TestContext,
  options: ConstructorParameters<typeof WebTransport>[0] = {}
): { transport: WebTransport; heard: Down[]; lost: number[][]; ends: (name: string) => void } => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { ends } = lifeLocks(t);
  FakeSharedWorker.made.clear();
  const transport = new WebTransport({
    onFatal: (worker) => assert.fail(`${worker} takes the app off the screen`),
    ...options,
  });
  const heard: Down[] = [];
  const lost: number[][] = [];
  transport.onMessage = (down) => heard.push(down);
  transport.onStreamsLost = (subs) => lost.push(subs);
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  accountSays({ t: 'snap', sub: 3, data: [] } as Down);
  heard.splice(0);
  [1, 2, 3].forEach((time) => {
    accountSays({ t: 'alive', lock: `dirac-life-${time}` });
    ends(String(time));
    t.mock.timers.tick(1_000);
  });
  accountSays({ t: 'alive', lock: 'dirac-life-4' });
  return { transport, heard, lost, ends };
};

test('a worker whose data is on the screen rests longer each time, and nothing goes', (t) => {
  const { transport, heard, lost, ends } = spent(t);
  const made = () => FakeSharedWorker.made.get('dirac-account-one');
  transport.send({ t: 'sub', id: 5, stream: 'rooms', params: {}, account: ME } as Up);
  const read = { t: 'req', id: 6, method: 'room.via', params: { roomId: '!r:b' }, account: ME };
  transport.send(read as Up);
  const once = { t: 'req', id: 16, method: 'room.create', params: { request: {} }, account: ME };
  transport.send(once as Up);
  lost.splice(0);
  const old = made();
  ends('4');
  // Its stream has no end, and is opened again; the question has its answer.
  assert.deepEqual(lost, [[5]]);
  assert.deepEqual(
    heard.map((down) => (down.t === 'res' && !down.ok ? [down.id, down.error.code] : down.t)),
    // The room may have been created: nobody is told that it was not.
    [
      [16, 'network'],
      [6, 'internal'],
    ]
  );
  const answers = () => heard.splice(0).map((down) => (down.t === 'res' ? down.id : down.t));
  assert.deepEqual(answers(), [16, 6]);
  transport.send({ t: 'sub', id: 7, stream: 'rooms', params: {}, account: ME } as Up);
  transport.send({ ...read, id: 8 } as Up);
  assert.deepEqual(answers(), [8], 'asked while it rests');

  t.mock.timers.tick(119_000);
  assert.equal(made(), old, 'it rests');
  t.mock.timers.tick(1_000);
  const second = made();
  assert.notEqual(second, old);
  assert.deepEqual(
    subsOf('dirac-account-one').map((sub) => (sub as { id: number }).id),
    [7]
  );
  transport.send({ ...read, id: 9 } as Up);
  assert.deepEqual(answers(), [], 'the new one is asked');

  // Gone once more: at once a rest twice as long.
  accountSays({ t: 'alive', lock: 'dirac-life-5' });
  ends('5');
  t.mock.timers.tick(239_000);
  assert.equal(made(), second);
  t.mock.timers.tick(1_000);
  const third = made();
  assert.notEqual(third, second);

  // One that lives for long is started again soon, as at first.
  accountSays({ t: 'alive', lock: 'dirac-life-6' });
  t.mock.timers.tick(600_001);
  ends('6');
  t.mock.timers.tick(1_000);
  assert.notEqual(made(), third);
  transport.close();
});

test('an account whose worker is gone starts by itself until its new worker is through', (t) => {
  const { transport } = spent(t);
  const reports = (phase: 'restoring' | 'ready') =>
    hubSays({
      t: 'diff',
      sub: 0,
      ops: [{ op: 'upsert', value: row({ ...retained, phase }) }],
    } as Down);
  assert.equal(transport.startsAnew('one'), true);
  assert.equal(transport.startsAnew('two'), false);
  // The hub's own word, before the new worker said anything.
  reports('ready');
  assert.equal(transport.startsAnew('one'), true);
  reports('restoring');
  assert.equal(transport.startsAnew('one'), true);
  reports('ready');
  t.mock.timers.tick(5_000);
  assert.equal(transport.startsAnew('one'), false);
  // A clear of the cache.
  reports('restoring');
  assert.equal(transport.startsAnew('one'), false);
  transport.close();
});

test('a start that is never reported does not hide a later one of the user’s', (t) => {
  const { transport } = spent(t);
  t.mock.timers.tick(39 * 60_000);
  assert.equal(transport.startsAnew('one'), true);
  t.mock.timers.tick(60_000);
  assert.equal(transport.startsAnew('one'), false);
  transport.close();
});

test('the user’s Try Again ends the rest of a worker', (t) => {
  const { transport, ends } = spent(t);
  const made = () => FakeSharedWorker.made.get('dirac-account-one');
  ends('4');
  const old = made();
  transport.hurry();
  t.mock.timers.tick(1_000);
  const second = made();
  assert.notEqual(second, old);
  // Tried for nothing: it rests again.
  accountSays({ t: 'alive', lock: 'dirac-life-5' });
  ends('5');
  t.mock.timers.tick(200_000);
  assert.equal(made(), second);
  transport.close();
  t.mock.timers.tick(3_600_000);
  assert.equal(made(), second, 'a tab that let go starts nothing');
});

test('a worker that breaks, or fails to start again, takes nothing off the screen', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  lifeLocks(t);
  FakeSharedWorker.made.clear();
  const failed: string[] = [];
  const transport = new WebTransport({ onFatal: (worker) => failed.push(worker) });
  transport.onMessage = () => undefined;
  const two = row({ account: '@two:example.org', slot: 'two', phase: 'ready' });
  hubSays({ t: 'snap', sub: 0, data: [retained, two] } as Down);
  accountSays({ t: 'snap', sub: 3, data: [] } as Down);
  const says = (worker: string, message: unknown) =>
    FakeSharedWorker.made.get(worker)?.port.onmessage?.({ data: message });
  ['dirac-account-one', 'dirac-account-two', 'dirac-hub'].forEach((worker) => {
    [1, 2, 3, 4, 5].forEach(() => {
      says(worker, { t: 'fatal', error: 'no memory' });
      t.mock.timers.tick(1_000);
    });
  });
  assert.deepEqual(failed, []);
  transport.close();
});

test('a worker that is gone is no reason to stay any more', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { ends } = lifeLocks(t);
  FakeSharedWorker.made.clear();
  unloadListeners.clear();
  const transport = new WebTransport();
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  accountSays({ t: 'alive', lock: 'dirac-life-one' });
  accountSays({ t: 'renewing', on: true, tabs: 1 });
  assert.equal(asksToStay(), true);
  ends('one');
  assert.equal(asksToStay(), false);
  transport.close();
});
