import test from 'node:test';
import assert from 'node:assert/strict';

// The module keeps its state (Map, dirty flag, scheduled flush, listener
// registration) at module scope and only touches localStorage /
// requestIdleCallback / window / document lazily, never at import time. Each
// test therefore gets a fresh module instance via a cache-busting query so the
// stubs below can be reconfigured per case.

type MessageCacheModule = typeof import('./message-cache');

const CACHE_KEY = 'dirac_message_cache';
const MAX_CACHE_SIZE = 5000;
const ME = '@me:example.org';

let stored: string | null = null;
// Every other key of the storage, which all tabs share as well.
const otherKeys = new Map<string, string>();
let setItemCalls = 0;
let setItemImpl: (value: string) => void = (value) => {
  stored = value;
};
// 'ok': normal storage; 'missing': `localStorage` is undefined;
// 'throws': merely reading `localStorage` throws (Chromium with storage blocked).
let storageMode: 'ok' | 'missing' | 'throws' = 'ok';

const storage = {
  getItem: (key: string): string | null =>
    key === CACHE_KEY ? stored : otherKeys.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (key !== CACHE_KEY) {
      otherKeys.set(key, value);
      return;
    }
    setItemCalls += 1;
    setItemImpl(value);
  },
  removeItem: (key: string) => {
    if (key === CACHE_KEY) stored = null;
    else otherKeys.delete(key);
  },
  clear: () => {
    stored = null;
    otherKeys.clear();
  },
  key: () => null,
  length: 0,
};

const idleCallbacks = new Map<number, () => void>();
let nextIdleId = 1;
let lastIdleOptions: unknown;
let idleAvailable = true;
const windowListeners = new Map<string, Array<() => void>>();
const documentListeners = new Map<string, Array<() => void>>();
let visibilityState = 'visible';

Object.defineProperty(globalThis, 'localStorage', {
  get: () => {
    if (storageMode === 'throws') throw new Error('SecurityError');
    return storageMode === 'ok' ? storage : undefined;
  },
  configurable: true,
});
Object.defineProperty(globalThis, 'requestIdleCallback', {
  get: () =>
    idleAvailable
      ? (cb: () => void, options?: unknown): number => {
          const id = nextIdleId;
          nextIdleId += 1;
          idleCallbacks.set(id, cb);
          lastIdleOptions = options;
          return id;
        }
      : undefined,
  configurable: true,
});
Object.defineProperty(globalThis, 'cancelIdleCallback', {
  value: (id: number) => {
    idleCallbacks.delete(id);
  },
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, 'window', {
  value: {
    addEventListener: (type: string, listener: () => void) => {
      windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]);
    },
  },
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, 'document', {
  value: {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: (type: string, listener: () => void) => {
      documentListeners.set(type, [...(documentListeners.get(type) ?? []), listener]);
    },
  },
  configurable: true,
  writable: true,
});

let moduleCase = 0;
async function loadFresh(): Promise<MessageCacheModule> {
  stored = null;
  otherKeys.clear();
  setItemCalls = 0;
  setItemImpl = (value) => {
    stored = value;
  };
  storageMode = 'ok';
  idleAvailable = true;
  idleCallbacks.clear();
  lastIdleOptions = undefined;
  windowListeners.clear();
  documentListeners.clear();
  visibilityState = 'visible';
  moduleCase += 1;
  return import(`./message-cache.ts?case=${moduleCase}`);
}

// Minimal fake setTimeout/clearTimeout for the requestIdleCallback-less path.
// (The installed @types/node predates node:test's mock.timers.)
function installFakeTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers = new Map<number, { cb: () => void; due: number }>();
  let now = 0;
  let nextId = 1;
  Object.defineProperty(globalThis, 'setTimeout', {
    value: (cb: () => void, ms: number): number => {
      const id = nextId;
      nextId += 1;
      timers.set(id, { cb, due: now + ms });
      return id;
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'clearTimeout', {
    value: (id: number) => {
      timers.delete(id);
    },
    configurable: true,
    writable: true,
  });
  return {
    pending: () => timers.size,
    tick(ms: number) {
      now += ms;
      Array.from(timers.entries())
        .filter(([, timer]) => timer.due <= now)
        .sort((a, b) => a[1].due - b[1].due)
        .forEach(([id, timer]) => {
          timers.delete(id);
          timer.cb();
        });
    },
    restore() {
      Object.defineProperty(globalThis, 'setTimeout', {
        value: realSetTimeout,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'clearTimeout', {
        value: realClearTimeout,
        configurable: true,
        writable: true,
      });
    },
  };
}

function runIdle() {
  const pending = Array.from(idleCallbacks.values());
  idleCallbacks.clear();
  pending.forEach((cb) => cb());
}

function firePagehide() {
  windowListeners.get('pagehide')?.forEach((listener) => listener());
}

function fireVisibility(state: string) {
  visibilityState = state;
  documentListeners.get('visibilitychange')?.forEach((listener) => listener());
}

/** The event IDs kept in storage for `ME`, and any other key as it is. */
function storedKeys(): string[] {
  return Object.keys(JSON.parse(stored ?? '{}')).map((key) =>
    key.startsWith(`${ME}|`) ? key.slice(ME.length + 1) : key
  );
}

/** Persisted entries as `ME` kept them. */
function mine(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).map(([key, value]) => [`${ME}|${key}`, value]));
}

test('many cacheMessage calls coalesce into a single idle-deferred write', async () => {
  const { cacheMessage, flushMessageCache, getCachedMessage } = await loadFresh();
  for (let i = 0; i < 100; i += 1) {
    cacheMessage(ME, `$a-${i}`, `body ${i}`, '@alice:example.org', 1000 + i, 'm.text');
  }
  assert.equal(setItemCalls, 0);
  assert.equal(idleCallbacks.size, 1);
  assert.deepEqual(lastIdleOptions, { timeout: 2000 });

  runIdle();
  assert.equal(setItemCalls, 1);
  assert.equal(storedKeys().length, 100);
  assert.deepEqual(JSON.parse(stored ?? '{}')[`${ME}|$a-7`], {
    body: 'body 7',
    sender: '@alice:example.org',
    ts: 1007,
    msgtype: 'm.text',
  });

  // Nothing dirty: a flush is a no-op, and re-caching a known id schedules nothing.
  flushMessageCache();
  cacheMessage(ME, '$a-0', 'changed', '@mallory:example.org', 1);
  assert.equal(idleCallbacks.size, 0);
  assert.equal(setItemCalls, 1);
  assert.equal(getCachedMessage(ME, '$a-0')?.body, 'body 0');
});

test('getCachedMessage reads entries that have not been flushed yet', async () => {
  const { cacheMessage, getCachedMessage } = await loadFresh();
  cacheMessage(ME, '$b', 'unsaved', '@bob:example.org', 2000);
  assert.equal(setItemCalls, 0);
  assert.deepEqual(getCachedMessage(ME, '$b'), {
    body: 'unsaved',
    sender: '@bob:example.org',
    ts: 2000,
    msgtype: undefined,
  });
  assert.equal(getCachedMessage(ME, '$missing'), undefined);

  runIdle();
  assert.equal(setItemCalls, 1);
  assert.ok(storedKeys().includes('$b'));
});

test('flushes when the document is hidden or the page unloads', async () => {
  const { cacheMessage } = await loadFresh();
  cacheMessage(ME, '$c', 'hide me', '@carol:example.org', 3000);
  assert.equal(idleCallbacks.size, 1);

  fireVisibility('hidden');
  assert.equal(setItemCalls, 1);
  assert.ok(storedKeys().includes('$c'));
  // The flush canceled the pending idle callback for real.
  assert.equal(idleCallbacks.size, 0);

  // Becoming visible again does not write.
  fireVisibility('visible');
  assert.equal(setItemCalls, 1);

  cacheMessage(ME, '$c2', 'unload', '@carol:example.org', 3001);
  assert.equal(idleCallbacks.size, 1);
  firePagehide();
  assert.equal(setItemCalls, 2);
  assert.ok(storedKeys().includes('$c2'));
  assert.equal(idleCallbacks.size, 0);
  runIdle();
  assert.equal(setItemCalls, 2);
});

test('installs the unload listeners exactly once', async () => {
  const { cacheMessage } = await loadFresh();
  for (let i = 0; i < 500; i += 1) {
    cacheMessage(ME, `$l-${i}`, 'x', '@lee:example.org', i);
    if (i % 100 === 0) runIdle();
  }
  assert.equal(windowListeners.get('pagehide')?.length, 1);
  assert.equal(documentListeners.get('visibilitychange')?.length, 1);
  assert.equal(windowListeners.get('visibilitychange'), undefined);
});

test('falls back to setTimeout when requestIdleCallback is unavailable', async () => {
  const { cacheMessage } = await loadFresh();
  const timers = installFakeTimers();
  try {
    idleAvailable = false;

    cacheMessage(ME, '$t', 'timer', '@tim:example.org', 5000);
    cacheMessage(ME, '$t2', 'timer', '@tim:example.org', 5001);
    assert.equal(idleCallbacks.size, 0);
    assert.equal(timers.pending(), 1);
    assert.equal(setItemCalls, 0);

    timers.tick(999);
    assert.equal(setItemCalls, 0);
    timers.tick(1);
    assert.equal(setItemCalls, 1);
    assert.deepEqual(storedKeys().sort(), ['$t', '$t2']);

    // A flush from pagehide clears the pending timer so it does not write twice.
    cacheMessage(ME, '$t3', 'timer', '@tim:example.org', 5002);
    assert.equal(timers.pending(), 1);
    firePagehide();
    assert.equal(setItemCalls, 2);
    assert.equal(timers.pending(), 0);
    timers.tick(5000);
    assert.equal(setItemCalls, 2);
  } finally {
    timers.restore();
  }
});

test('a throwing setItem evicts half, retries once, and never propagates', async () => {
  const { cacheMessage, getCachedMessage } = await loadFresh();
  for (let i = 0; i < 10; i += 1) {
    cacheMessage(ME, `$old-${i}`, `old ${i}`, '@dave:example.org', 100 + i);
  }
  runIdle();
  assert.equal(setItemCalls, 1);

  setItemImpl = () => {
    throw new Error('QuotaExceededError');
  };
  cacheMessage(ME, '$d', 'too big', '@dave:example.org', 4000);

  assert.doesNotThrow(() => runIdle());
  assert.equal(setItemCalls, 3);
  // Entry survives in memory even though persistence failed.
  assert.equal(getCachedMessage(ME, '$d')?.body, 'too big');
  // Oldest entries were dropped for the retry; the newest one was kept.
  assert.equal(getCachedMessage(ME, '$old-0'), undefined);
  assert.equal(getCachedMessage(ME, '$old-9')?.body, 'old 9');

  setItemImpl = (value) => {
    stored = value;
  };
  cacheMessage(ME, '$d2', 'fits', '@dave:example.org', 4001);
  assert.doesNotThrow(() => runIdle());
  assert.equal(setItemCalls, 4);
  assert.deepEqual(storedKeys().sort(), ['$d', '$d2', '$old-6', '$old-7', '$old-8', '$old-9']);
});

// The homeserver no longer has these texts: what is cut here is gone.
test('a long text is kept whole, also when it is read back and written again', async () => {
  const long = 'x'.repeat(20_000);
  const first = await loadFresh();
  first.cacheMessage(ME, '$long', long, '@eve:example.org', 1);
  runIdle();
  const persisted = stored;
  const second = await loadFresh();
  stored = persisted;
  second.cacheMessage(ME, '$next', 'next', '@eve:example.org', 2);
  runIdle();
  assert.equal(second.getCachedMessage(ME, '$long')?.body, long);
  assert.deepEqual(storedKeys().sort(), ['$long', '$next']);
});

test('keeps only the newest entries once over capacity', async () => {
  const { cacheMessage, getCachedMessage } = await loadFresh();
  const base = 1_000_000;
  for (let i = 0; i <= MAX_CACHE_SIZE; i += 1) {
    cacheMessage(ME, `$cap-${i}`, `m${i}`, '@eve:example.org', base + i);
  }
  // Over-cap entries remain readable until the flush evicts them.
  assert.equal(getCachedMessage(ME, '$cap-0')?.body, 'm0');
  runIdle();

  const keys = storedKeys();
  assert.equal(keys.length, MAX_CACHE_SIZE);
  assert.ok(keys.every((key) => key.startsWith('$cap-')));
  assert.ok(!keys.includes('$cap-0'));
  assert.ok(keys.includes('$cap-1'));
  assert.ok(keys.includes(`$cap-${MAX_CACHE_SIZE}`));
  assert.equal(getCachedMessage(ME, '$cap-0'), undefined);
});

test('enforces the cap in memory even when storage is unavailable', async () => {
  const { cacheMessage, getCachedMessage } = await loadFresh();
  storageMode = 'missing';
  for (let i = 0; i <= MAX_CACHE_SIZE; i += 1) {
    cacheMessage(ME, `$nostore-${i}`, `m${i}`, '@eve:example.org', i);
  }
  assert.doesNotThrow(() => runIdle());
  assert.equal(setItemCalls, 0);
  assert.equal(getCachedMessage(ME, '$nostore-0'), undefined);
  assert.equal(getCachedMessage(ME, '$nostore-1')?.body, 'm1');
  assert.equal(getCachedMessage(ME, `$nostore-${MAX_CACHE_SIZE}`)?.body, `m${MAX_CACHE_SIZE}`);
});

test('a localStorage getter that throws never surfaces to callers', async () => {
  const { cacheMessage, getCachedMessage, flushMessageCache, clearMessageCache } =
    await loadFresh();
  storageMode = 'throws';
  assert.doesNotThrow(() => cacheMessage(ME, '$sec', 'blocked', '@sue:example.org', 1));
  assert.equal(getCachedMessage(ME, '$sec')?.body, 'blocked');
  assert.doesNotThrow(() => runIdle());
  assert.doesNotThrow(() => flushMessageCache());
  assert.doesNotThrow(() => clearMessageCache());
  assert.equal(getCachedMessage(ME, '$sec'), undefined);
});

test('loads what an account kept, and drops entries kept for no account', async () => {
  const kept = {
    '$kept-1': { body: 'one', sender: '@old:example.org', ts: 10, msgtype: 'm.text' },
    '$kept-2': { body: 'two', sender: '@old:example.org', ts: 20 },
  };
  const { cacheMessage, getCachedMessage } = await loadFresh();
  // Kept before texts were kept per account: nobody it could be shown to.
  stored = JSON.stringify({
    ...mine(kept),
    $unowned: { body: 'whose?', sender: '@old:example.org', ts: 5 },
  });

  assert.deepEqual(getCachedMessage(ME, '$kept-1'), kept['$kept-1']);
  assert.deepEqual(getCachedMessage(ME, '$kept-2'), kept['$kept-2']);
  assert.equal(getCachedMessage(ME, '$unowned'), undefined);

  // New entries are persisted alongside the loaded ones, the unowned one gone.
  cacheMessage(ME, '$new', 'three', '@new:example.org', 30);
  runIdle();
  assert.deepEqual(JSON.parse(stored ?? '{}'), {
    ...mine(kept),
    ...mine({ $new: { body: 'three', sender: '@new:example.org', ts: 30 } }),
  });
});

test('an account reads only what it kept, and forgetting it leaves the others', async () => {
  const { cacheMessage, getCachedMessage, forgetAccountMessages } = await loadFresh();
  const other = '@other:example.org';
  cacheMessage(ME, '$shared', 'mine', '@friend:example.org', 1);
  cacheMessage(other, '$shared', 'theirs', '@friend:example.org', 1);
  cacheMessage(other, '$only-theirs', 'secret', '@friend:example.org', 2);
  assert.equal(getCachedMessage(ME, '$shared')?.body, 'mine');
  assert.equal(getCachedMessage(other, '$shared')?.body, 'theirs');
  assert.equal(getCachedMessage(ME, '$only-theirs'), undefined);

  // Written at once, not when the page next becomes idle.
  forgetAccountMessages(other);
  assert.equal(setItemCalls, 1);
  assert.equal(idleCallbacks.size, 0);
  assert.deepEqual(storedKeys(), ['$shared']);
  assert.equal(getCachedMessage(other, '$shared'), undefined);
  assert.equal(getCachedMessage(other, '$only-theirs'), undefined);
  assert.equal(getCachedMessage(ME, '$shared')?.body, 'mine');
});

test('forgetting an account also drops what it kept in an earlier run', async () => {
  const { getCachedMessage, forgetAccountMessages } = await loadFresh();
  stored = JSON.stringify({
    ...mine({ $mine: { body: 'stays', sender: '@x:example.org', ts: 1 } }),
    '@gone:example.org|$theirs': { body: 'goes', sender: '@x:example.org', ts: 2 },
  });
  forgetAccountMessages('@gone:example.org');
  assert.deepEqual(storedKeys(), ['$mine']);
  assert.equal(getCachedMessage('@gone:example.org', '$theirs'), undefined);
});

/** A second tab of the page, sharing the first one's storage. */
async function anotherTab(): Promise<MessageCacheModule> {
  moduleCase += 1;
  return import(`./message-cache.ts?case=${moduleCase}`);
}

test('a tab never writes the texts of an account removed in another tab, before it heard of it', async () => {
  const other = '@other:example.org';
  // Two tabs of the page, both showing both accounts. The second kept texts
  // it has not written yet.
  const first = await loadFresh();
  const second = await anotherTab();
  second.cacheMessage(other, '$theirs', 'secret', '@friend:example.org', 1);
  second.cacheMessage(ME, '$mine', 'kept', '@friend:example.org', 2);

  // The first tab removes the other account. The second has not processed
  // anything since, and writes as the page goes away.
  first.markAccountRemoving(other);
  first.forgetAccountMessages(other);
  second.flushMessageCache();
  assert.deepEqual(storedKeys().sort(), ['$mine']);
  assert.equal(second.getCachedMessage(other, '$theirs'), undefined);

  // Nor does it keep one shown meanwhile.
  second.cacheMessage(other, '$late', 'secret too', '@friend:example.org', 3);
  second.flushMessageCache();
  assert.equal(second.getCachedMessage(other, '$late'), undefined);
  assert.deepEqual(storedKeys().sort(), ['$mine']);
});

test('a tab never writes a text it kept before the account was removed, also once it is back', async () => {
  const first = await loadFresh();
  const second = await anotherTab();
  second.cacheMessage(ME, '$before', 'from the old session', '@friend:example.org', 1);
  first.markAccountRemoving(ME);
  first.forgetAccountMessages(ME);
  // Signed in again with a new session, in the first tab.
  first.accountSignedIn(ME);
  second.flushMessageCache();
  assert.deepEqual(storedKeys(), []);
  // What is shown from now on is kept again.
  second.cacheMessage(ME, '$after', 'from the new session', '@friend:example.org', 2);
  second.flushMessageCache();
  assert.deepEqual(storedKeys(), ['$after']);
});

test('a tab that shows the account again while it is being removed keeps nothing of it', async () => {
  const first = await loadFresh();
  const second = await anotherTab();
  first.markAccountRemoving(ME);
  // The second tab mounts the account's client once more (another account
  // was shown, then this one), before the removal reaches it.
  second.openMessageCache();
  second.cacheMessage(ME, '$shown', 'secret', '@friend:example.org', 1);
  second.flushMessageCache();
  first.forgetAccountMessages(ME);
  second.cacheMessage(ME, '$later', 'secret too', '@friend:example.org', 2);
  second.flushMessageCache();
  assert.deepEqual(storedKeys(), []);
  assert.equal(second.getCachedMessage(ME, '$later'), undefined);
});

test('the removal of the last account holds in other tabs after the storage is cleared', async () => {
  const first = await loadFresh();
  const second = await anotherTab();
  second.cacheMessage(ME, '$pending', 'secret', '@friend:example.org', 1);
  first.markAccountRemoving(ME);
  first.forgetAccountMessages(ME);
  // The last account went: the whole storage is cleared.
  localStorage.clear();
  first.clearMessageCache();
  second.flushMessageCache();
  assert.deepEqual(storedKeys(), []);
});

test("a removal that failed keeps the account's texts again", async () => {
  const first = await loadFresh();
  const second = await anotherTab();
  first.markAccountRemoving(ME);
  first.unmarkAccountRemoving(ME);
  second.cacheMessage(ME, '$kept', 'still here', '@friend:example.org', 1);
  second.flushMessageCache();
  assert.deepEqual(storedKeys(), ['$kept']);
});

test('a tab keeps what another tab kept meanwhile', async () => {
  const first = await loadFresh();
  const second = await loadFresh();
  // The second tab read the storage before the first wrote to it.
  assert.equal(second.getCachedMessage(ME, '$first'), undefined);
  first.cacheMessage(ME, '$first', 'one', '@friend:example.org', 1);
  first.flushMessageCache();
  second.cacheMessage(ME, '$second', 'two', '@friend:example.org', 2);
  second.flushMessageCache();
  assert.deepEqual(storedKeys().sort(), ['$first', '$second']);
  assert.equal(second.getCachedMessage(ME, '$first')?.body, 'one');
});

/** A store near its limit, as `ME` kept it. */
const largeStore = () =>
  JSON.stringify(
    mine(
      Object.fromEntries(
        Array.from({ length: 4000 }, (_, index) => [
          `$large-${index}`,
          { body: `kept ${index}`, sender: '@old:example.org', ts: index },
        ])
      )
    )
  );

test('a large store is not written again for every message, but when the page is left', async () => {
  const { cacheMessage } = await loadFresh();
  const timers = installFakeTimers();
  try {
    stored = largeStore();
    cacheMessage(ME, '$one', 'one', '@friend:example.org', 5001);
    runIdle();
    assert.equal(setItemCalls, 1);

    // A message a second: none of them writes the whole store on its own.
    for (let second = 0; second < 9; second += 1) {
      cacheMessage(ME, `$more-${second}`, 'more', '@friend:example.org', 5002 + second);
      timers.tick(1000);
      runIdle();
    }
    assert.equal(setItemCalls, 1);
    timers.tick(2000);
    runIdle();
    assert.equal(setItemCalls, 2);
    assert.ok(storedKeys().includes('$more-0') && storedKeys().includes('$more-8'));

    // What waits is written at once as the page is hidden or left.
    cacheMessage(ME, '$last', 'last', '@friend:example.org', 6000);
    fireVisibility('hidden');
    assert.equal(setItemCalls, 3);
    assert.ok(storedKeys().includes('$last'));
    assert.equal(timers.pending(), 0);
  } finally {
    timers.restore();
  }
});

test('a store that is as this tab left it is not read again, one that another tab wrote is', async () => {
  const first = await loadFresh();
  const second = await anotherTab();
  stored = largeStore();
  const { parse } = JSON;
  let parsed = 0;
  JSON.parse = ((text: string) => {
    if (text.length > 100_000) parsed += 1;
    return parse(text);
  }) as typeof JSON.parse;
  try {
    first.cacheMessage(ME, '$one', 'one', '@friend:example.org', 5001);
    first.flushMessageCache();
    first.cacheMessage(ME, '$two', 'two', '@friend:example.org', 5002);
    first.flushMessageCache();
    assert.equal(parsed, 1);

    second.cacheMessage(ME, '$theirs', 'theirs', '@friend:example.org', 5003);
    second.flushMessageCache();
    parsed = 0;
    first.cacheMessage(ME, '$three', 'three', '@friend:example.org', 5004);
    first.flushMessageCache();
    assert.equal(parsed, 1);
  } finally {
    JSON.parse = parse;
  }
  assert.equal(first.getCachedMessage(ME, '$theirs')?.body, 'theirs');
  const keys = storedKeys();
  assert.equal(keys.length, 4004);
  ['$one', '$two', '$theirs', '$three', '$large-0'].forEach((key) => assert.ok(keys.includes(key)));
});

test('an account being removed in another tab leaves a store this tab did not read again', async () => {
  const other = '@other:example.org';
  const first = await loadFresh();
  const second = await anotherTab();
  first.cacheMessage(other, '$theirs', 'secret', '@friend:example.org', 1);
  first.cacheMessage(ME, '$mine', 'kept', '@friend:example.org', 2);
  first.flushMessageCache();
  second.markAccountRemoving(other);
  first.cacheMessage(ME, '$next', 'next', '@friend:example.org', 3);
  first.flushMessageCache();
  assert.deepEqual(storedKeys().sort(), ['$mine', '$next']);
  assert.equal(first.getCachedMessage(other, '$theirs'), undefined);
});

const invalidPersistedValues: Array<[label: string, persisted: string]> = [
  ['malformed JSON', '{not json'],
  ['a JSON string', JSON.stringify('nope')],
  ['a JSON number', '42'],
  ['a JSON array', JSON.stringify([{ body: 'a', sender: 'b', ts: 1 }])],
  ['null', 'null'],
];
invalidPersistedValues.forEach(([label, persisted]) => {
  test(`starts empty when the persisted value is ${label}`, async () => {
    const { cacheMessage, getCachedMessage } = await loadFresh();
    stored = persisted;
    assert.doesNotThrow(() => cacheMessage(ME, '$fresh', 'ok', '@f:example.org', 1));
    assert.equal(getCachedMessage(ME, '0'), undefined);
    assert.doesNotThrow(() => runIdle());
    assert.deepEqual(storedKeys(), ['$fresh']);
  });
});

test('drops invalid persisted entries and still flushes without throwing', async () => {
  const { cacheMessage, getCachedMessage } = await loadFresh();
  stored = JSON.stringify(
    mine({
      $null: null,
      $string: 'text',
      $number: 7,
      $array: ['body', 'sender', 1],
      $noBody: { sender: '@x:example.org', ts: 1 },
      $bodyNotString: { body: 5, sender: '@x:example.org', ts: 1 },
      $noSender: { body: 'b', ts: 1 },
      $noTs: { body: 'b', sender: '@x:example.org' },
      $tsString: { body: 'b', sender: '@x:example.org', ts: '1' },
      $tsNaN: { body: 'b', sender: '@x:example.org', ts: 'NaN' },
      $msgtypeNumber: { body: 'b', sender: '@x:example.org', ts: 1, msgtype: 7 },
      $good: { body: 'b', sender: '@x:example.org', ts: 2 },
      $goodTyped: { body: 'b', sender: '@x:example.org', ts: 3, msgtype: 'm.notice' },
    })
  );

  assert.equal(getCachedMessage(ME, '$null'), undefined);
  assert.equal(getCachedMessage(ME, '$noBody'), undefined);
  assert.equal(getCachedMessage(ME, '$tsString'), undefined);
  assert.deepEqual(getCachedMessage(ME, '$good'), { body: 'b', sender: '@x:example.org', ts: 2 });
  assert.deepEqual(getCachedMessage(ME, '$goodTyped'), {
    body: 'b',
    sender: '@x:example.org',
    ts: 3,
    msgtype: 'm.notice',
  });
  // An invalid msgtype is dropped from an otherwise valid entry.
  assert.deepEqual(getCachedMessage(ME, '$msgtypeNumber'), {
    body: 'b',
    sender: '@x:example.org',
    ts: 1,
  });

  // Push over the cap so the eviction comparator runs over every entry.
  for (let i = 0; i < MAX_CACHE_SIZE; i += 1) {
    cacheMessage(ME, `$fill-${i}`, 'f', '@x:example.org', 100 + i);
  }
  assert.doesNotThrow(() => runIdle());
  assert.doesNotThrow(() => firePagehide());
  const keys = storedKeys();
  assert.equal(keys.length, MAX_CACHE_SIZE);
  assert.ok(!keys.includes('$null'));
  assert.ok(!keys.includes('$msgtypeNumber'));
  assert.ok(keys.includes('$fill-0'));
});

test('clearMessageCache on logout stops the pagehide flush from resurrecting bodies', async () => {
  const { cacheMessage, getCachedMessage, clearMessageCache } = await loadFresh();
  cacheMessage(ME, '$secret-1', 'plaintext one', '@me:example.org', 1);
  cacheMessage(ME, '$secret-2', 'plaintext two', '@me:example.org', 2);
  assert.equal(idleCallbacks.size, 1);
  const before = setItemCalls;

  // logout: localStorage.clear() then clearMessageCache() then reload() -> pagehide.
  // Persist something first so removeItem has a real record to purge.
  runIdle();
  assert.equal(setItemCalls, before + 1);
  assert.deepEqual(storedKeys().sort(), ['$secret-1', '$secret-2']);
  cacheMessage(ME, '$secret-3', 'plaintext three', '@me:example.org', 3);
  assert.equal(idleCallbacks.size, 1);

  clearMessageCache();
  assert.equal(idleCallbacks.size, 0);
  // removeItem ran: the persisted record is gone without a manual reset.
  assert.equal(stored, null);
  firePagehide();
  fireVisibility('hidden');
  runIdle();

  assert.equal(setItemCalls, before + 1);
  assert.equal(stored, null);
  assert.equal(getCachedMessage(ME, '$secret-1'), undefined);
  assert.equal(getCachedMessage(ME, '$secret-2'), undefined);
  assert.equal(getCachedMessage(ME, '$secret-3'), undefined);

  // The cache stays loaded-but-empty: stale persisted data is not re-read.
  stored = JSON.stringify(mine({ $stale: { body: 'stale', sender: '@me:example.org', ts: 1 } }));
  assert.equal(getCachedMessage(ME, '$stale'), undefined);
  stored = null;

  // It is closed afterward: new entries are neither kept nor scheduled.
  cacheMessage(ME, '$after', 'after', '@me:example.org', 4);
  assert.equal(getCachedMessage(ME, '$after'), undefined);
  assert.equal(idleCallbacks.size, 0);
  runIdle();
  assert.equal(setItemCalls, before + 1);
  assert.equal(stored, null);
});

test('a cacheMessage call after clearMessageCache never reaches storage', async () => {
  const { cacheMessage, getCachedMessage, clearMessageCache, flushMessageCache } =
    await loadFresh();
  // Prime once so the pagehide/visibilitychange listeners are installed, as
  // they would be in a real session before logout.
  cacheMessage(ME, '$primed', 'primed', '@me:example.org', 1);
  runIdle();
  assert.equal(setItemCalls, 1);
  assert.equal(windowListeners.get('pagehide')?.length, 1);
  assert.equal(documentListeners.get('visibilitychange')?.length, 1);

  clearMessageCache();
  assert.equal(stored, null);

  // A React commit landing between the purge and the async reload.
  cacheMessage(ME, '$late', 'plaintext after logout', '@me:example.org', 2);
  assert.equal(getCachedMessage(ME, '$late'), undefined);
  assert.equal(idleCallbacks.size, 0);

  firePagehide();
  runIdle();
  assert.equal(setItemCalls, 1);
  assert.equal(stored, null);

  fireVisibility('hidden');
  assert.equal(setItemCalls, 1);
  assert.equal(stored, null);

  assert.doesNotThrow(() => flushMessageCache());
  assert.equal(setItemCalls, 1);
  assert.equal(stored, null);
});

test('clearMessageCache also cancels a pending timer flush', async () => {
  const { cacheMessage, clearMessageCache } = await loadFresh();
  const timers = installFakeTimers();
  try {
    idleAvailable = false;
    cacheMessage(ME, '$timed', 'plaintext', '@me:example.org', 1);
    assert.equal(timers.pending(), 1);
    clearMessageCache();
    assert.equal(timers.pending(), 0);
    timers.tick(10_000);
    assert.equal(setItemCalls, 0);
    assert.equal(stored, null);
  } finally {
    timers.restore();
  }
});

// Sanity check on the harness itself: cancelIdleCallback must really remove
// the callback, otherwise the "no callback remains" assertions above are vacuous.
test('harness: cancelIdleCallback stub removes the callback', () => {
  idleAvailable = true;
  idleCallbacks.clear();
  const id = requestIdleCallback(() => undefined);
  assert.equal(idleCallbacks.size, 1);
  cancelIdleCallback(id);
  assert.equal(idleCallbacks.size, 0);
});
