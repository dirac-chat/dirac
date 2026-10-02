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

let stored: string | null = null;
let setItemCalls = 0;
let setItemImpl: (value: string) => void = (value) => {
  stored = value;
};
// 'ok': normal storage; 'missing': `localStorage` is undefined;
// 'throws': merely reading `localStorage` throws (Chromium with storage blocked).
let storageMode: 'ok' | 'missing' | 'throws' = 'ok';

const storage = {
  getItem: (key: string): string | null => (key === CACHE_KEY ? stored : null),
  setItem: (key: string, value: string) => {
    assert.equal(key, CACHE_KEY);
    setItemCalls += 1;
    setItemImpl(value);
  },
  removeItem: (key: string) => {
    if (key === CACHE_KEY) stored = null;
  },
  clear: () => undefined,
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

function storedKeys(): string[] {
  return Object.keys(JSON.parse(stored ?? '{}'));
}

test('many cacheMessage calls coalesce into a single idle-deferred write', async () => {
  const { cacheMessage, flushMessageCache, getCachedMessage } = await loadFresh();
  for (let i = 0; i < 100; i += 1) {
    cacheMessage(`$a-${i}`, `body ${i}`, '@alice:example.org', 1000 + i, 'm.text');
  }
  assert.equal(setItemCalls, 0);
  assert.equal(idleCallbacks.size, 1);
  assert.deepEqual(lastIdleOptions, { timeout: 2000 });

  runIdle();
  assert.equal(setItemCalls, 1);
  assert.equal(storedKeys().length, 100);
  assert.deepEqual(JSON.parse(stored ?? '{}')['$a-7'], {
    body: 'body 7',
    sender: '@alice:example.org',
    ts: 1007,
    msgtype: 'm.text',
  });

  // Nothing dirty: a flush is a no-op, and re-caching a known id schedules nothing.
  flushMessageCache();
  cacheMessage('$a-0', 'changed', '@mallory:example.org', 1);
  assert.equal(idleCallbacks.size, 0);
  assert.equal(setItemCalls, 1);
  assert.equal(getCachedMessage('$a-0')?.body, 'body 0');
});

test('getCachedMessage reads entries that have not been flushed yet', async () => {
  const { cacheMessage, getCachedMessage } = await loadFresh();
  cacheMessage('$b', 'unsaved', '@bob:example.org', 2000);
  assert.equal(setItemCalls, 0);
  assert.deepEqual(getCachedMessage('$b'), {
    body: 'unsaved',
    sender: '@bob:example.org',
    ts: 2000,
    msgtype: undefined,
  });
  assert.equal(getCachedMessage('$missing'), undefined);

  runIdle();
  assert.equal(setItemCalls, 1);
  assert.ok(storedKeys().includes('$b'));
});

test('flushes when the document is hidden or the page unloads', async () => {
  const { cacheMessage } = await loadFresh();
  cacheMessage('$c', 'hide me', '@carol:example.org', 3000);
  assert.equal(idleCallbacks.size, 1);

  fireVisibility('hidden');
  assert.equal(setItemCalls, 1);
  assert.ok(storedKeys().includes('$c'));
  // The flush cancelled the pending idle callback for real.
  assert.equal(idleCallbacks.size, 0);

  // Becoming visible again does not write.
  fireVisibility('visible');
  assert.equal(setItemCalls, 1);

  cacheMessage('$c2', 'unload', '@carol:example.org', 3001);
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
    cacheMessage(`$l-${i}`, 'x', '@lee:example.org', i);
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

    cacheMessage('$t', 'timer', '@tim:example.org', 5000);
    cacheMessage('$t2', 'timer', '@tim:example.org', 5001);
    assert.equal(idleCallbacks.size, 0);
    assert.equal(timers.pending(), 1);
    assert.equal(setItemCalls, 0);

    timers.tick(999);
    assert.equal(setItemCalls, 0);
    timers.tick(1);
    assert.equal(setItemCalls, 1);
    assert.deepEqual(storedKeys().sort(), ['$t', '$t2']);

    // A flush from pagehide clears the pending timer so it does not write twice.
    cacheMessage('$t3', 'timer', '@tim:example.org', 5002);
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
    cacheMessage(`$old-${i}`, `old ${i}`, '@dave:example.org', 100 + i);
  }
  runIdle();
  assert.equal(setItemCalls, 1);

  setItemImpl = () => {
    throw new Error('QuotaExceededError');
  };
  cacheMessage('$d', 'too big', '@dave:example.org', 4000);

  assert.doesNotThrow(() => runIdle());
  assert.equal(setItemCalls, 3);
  // Entry survives in memory even though persistence failed.
  assert.equal(getCachedMessage('$d')?.body, 'too big');
  // Oldest entries were dropped for the retry; the newest one was kept.
  assert.equal(getCachedMessage('$old-0'), undefined);
  assert.equal(getCachedMessage('$old-9')?.body, 'old 9');

  setItemImpl = (value) => {
    stored = value;
  };
  cacheMessage('$d2', 'fits', '@dave:example.org', 4001);
  assert.doesNotThrow(() => runIdle());
  assert.equal(setItemCalls, 4);
  assert.deepEqual(storedKeys().sort(), ['$d', '$d2', '$old-6', '$old-7', '$old-8', '$old-9']);
});

test('keeps only the newest entries once over capacity', async () => {
  const { cacheMessage, getCachedMessage } = await loadFresh();
  const base = 1_000_000;
  for (let i = 0; i <= MAX_CACHE_SIZE; i += 1) {
    cacheMessage(`$cap-${i}`, `m${i}`, '@eve:example.org', base + i);
  }
  // Over-cap entries remain readable until the flush evicts them.
  assert.equal(getCachedMessage('$cap-0')?.body, 'm0');
  runIdle();

  const keys = storedKeys();
  assert.equal(keys.length, MAX_CACHE_SIZE);
  assert.ok(keys.every((key) => key.startsWith('$cap-')));
  assert.ok(!keys.includes('$cap-0'));
  assert.ok(keys.includes('$cap-1'));
  assert.ok(keys.includes(`$cap-${MAX_CACHE_SIZE}`));
  assert.equal(getCachedMessage('$cap-0'), undefined);
});

test('enforces the cap in memory even when storage is unavailable', async () => {
  const { cacheMessage, getCachedMessage } = await loadFresh();
  storageMode = 'missing';
  for (let i = 0; i <= MAX_CACHE_SIZE; i += 1) {
    cacheMessage(`$nostore-${i}`, `m${i}`, '@eve:example.org', i);
  }
  assert.doesNotThrow(() => runIdle());
  assert.equal(setItemCalls, 0);
  assert.equal(getCachedMessage('$nostore-0'), undefined);
  assert.equal(getCachedMessage('$nostore-1')?.body, 'm1');
  assert.equal(getCachedMessage(`$nostore-${MAX_CACHE_SIZE}`)?.body, `m${MAX_CACHE_SIZE}`);
});

test('a localStorage getter that throws never surfaces to callers', async () => {
  const { cacheMessage, getCachedMessage, flushMessageCache, clearMessageCache } =
    await loadFresh();
  storageMode = 'throws';
  assert.doesNotThrow(() => cacheMessage('$sec', 'blocked', '@sue:example.org', 1));
  assert.equal(getCachedMessage('$sec')?.body, 'blocked');
  assert.doesNotThrow(() => runIdle());
  assert.doesNotThrow(() => flushMessageCache());
  assert.doesNotThrow(() => clearMessageCache());
  assert.equal(getCachedMessage('$sec'), undefined);
});

test('loads the legacy persisted record format', async () => {
  const legacy = {
    '$legacy-1': { body: 'one', sender: '@old:example.org', ts: 10, msgtype: 'm.text' },
    '$legacy-2': { body: 'two', sender: '@old:example.org', ts: 20 },
  };
  const { cacheMessage, getCachedMessage } = await loadFresh();
  stored = JSON.stringify(legacy);

  assert.deepEqual(getCachedMessage('$legacy-1'), legacy['$legacy-1']);
  assert.deepEqual(getCachedMessage('$legacy-2'), legacy['$legacy-2']);

  // New entries are persisted alongside the loaded ones in the same format.
  cacheMessage('$new', 'three', '@new:example.org', 30);
  runIdle();
  assert.deepEqual(JSON.parse(stored ?? '{}'), {
    ...legacy,
    $new: { body: 'three', sender: '@new:example.org', ts: 30 },
  });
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
    assert.doesNotThrow(() => cacheMessage('$fresh', 'ok', '@f:example.org', 1));
    assert.equal(getCachedMessage('0'), undefined);
    assert.doesNotThrow(() => runIdle());
    assert.deepEqual(storedKeys(), ['$fresh']);
  });
});

test('drops invalid persisted entries and still flushes without throwing', async () => {
  const { cacheMessage, getCachedMessage } = await loadFresh();
  stored = JSON.stringify({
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
  });

  assert.equal(getCachedMessage('$null'), undefined);
  assert.equal(getCachedMessage('$noBody'), undefined);
  assert.equal(getCachedMessage('$tsString'), undefined);
  assert.deepEqual(getCachedMessage('$good'), { body: 'b', sender: '@x:example.org', ts: 2 });
  assert.deepEqual(getCachedMessage('$goodTyped'), {
    body: 'b',
    sender: '@x:example.org',
    ts: 3,
    msgtype: 'm.notice',
  });
  // An invalid msgtype is dropped from an otherwise valid entry.
  assert.deepEqual(getCachedMessage('$msgtypeNumber'), {
    body: 'b',
    sender: '@x:example.org',
    ts: 1,
  });

  // Push over the cap so the eviction comparator runs over every entry.
  for (let i = 0; i < MAX_CACHE_SIZE; i += 1) {
    cacheMessage(`$fill-${i}`, 'f', '@x:example.org', 100 + i);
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
  cacheMessage('$secret-1', 'plaintext one', '@me:example.org', 1);
  cacheMessage('$secret-2', 'plaintext two', '@me:example.org', 2);
  assert.equal(idleCallbacks.size, 1);
  const before = setItemCalls;

  // logout: localStorage.clear() then clearMessageCache() then reload() -> pagehide.
  // Persist something first so removeItem has a real record to purge.
  runIdle();
  assert.equal(setItemCalls, before + 1);
  assert.deepEqual(storedKeys().sort(), ['$secret-1', '$secret-2']);
  cacheMessage('$secret-3', 'plaintext three', '@me:example.org', 3);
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
  assert.equal(getCachedMessage('$secret-1'), undefined);
  assert.equal(getCachedMessage('$secret-2'), undefined);
  assert.equal(getCachedMessage('$secret-3'), undefined);

  // The cache stays loaded-but-empty: stale persisted data is not re-read.
  stored = JSON.stringify({ $stale: { body: 'stale', sender: '@me:example.org', ts: 1 } });
  assert.equal(getCachedMessage('$stale'), undefined);
  stored = null;

  // It is closed afterward: new entries are neither kept nor scheduled.
  cacheMessage('$after', 'after', '@me:example.org', 4);
  assert.equal(getCachedMessage('$after'), undefined);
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
  cacheMessage('$primed', 'primed', '@me:example.org', 1);
  runIdle();
  assert.equal(setItemCalls, 1);
  assert.equal(windowListeners.get('pagehide')?.length, 1);
  assert.equal(documentListeners.get('visibilitychange')?.length, 1);

  clearMessageCache();
  assert.equal(stored, null);

  // A React commit landing between the purge and the async reload.
  cacheMessage('$late', 'plaintext after logout', '@me:example.org', 2);
  assert.equal(getCachedMessage('$late'), undefined);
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
    cacheMessage('$timed', 'plaintext', '@me:example.org', 1);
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
