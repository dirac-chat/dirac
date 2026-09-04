import test from 'node:test';
import assert from 'node:assert/strict';

// The module keeps its cache, queue and generation counter at module scope,
// so each test gets a fresh instance via a cache-busting query — same
// approach as src/app/plugins/message-cache.test.ts.

type MediaCacheModule = typeof import('./media-cache');

let moduleCase = 0;
async function loadFresh(limits?: {
  maxCacheBytes?: number;
  maxEntryBytes?: number;
  maxConcurrentLoads?: number;
  maxHighPriorityLoads?: number;
}): Promise<MediaCacheModule> {
  moduleCase += 1;
  const mod: MediaCacheModule = await import(`./media-cache.ts?case=${moduleCase}`);
  if (limits) mod.__setMediaCacheLimitsForTesting(limits);
  return mod;
}

function makeBlob(bytes: number, tag = 'x'): Blob {
  return new Blob([tag.repeat(bytes)]);
}

// The queue's bookkeeping runs at the tail of a `.then().catch().finally()`
// chain, which takes a few microtask hops past a gate's resolve/reject.
// A macrotask boundary (setTimeout) is a cheap, deterministic way to wait for
// the whole microtask queue — including those chained hops — to drain.
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

// A promise a test can resolve/reject from outside, to control exactly when a
// queued loader "finishes" its fake download.
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function resolveGate(gates: Map<string, ReturnType<typeof deferred<Blob>>>, key: string): void {
  const gate = gates.get(key);
  assert.ok(gate, `no gate registered for "${key}"`);
  gate.resolve(makeBlob(1));
}

test('buildMediaCacheKey is stable for identical inputs and differs when any part changes', async () => {
  const { buildMediaCacheKey } = await loadFresh();
  const base = { url: 'https://example.org/media/abc', mimeType: 'image/png' };
  assert.equal(buildMediaCacheKey(base), buildMediaCacheKey({ ...base }));
  assert.notEqual(buildMediaCacheKey(base), buildMediaCacheKey({ ...base, url: 'other' }));
  assert.notEqual(
    buildMediaCacheKey(base),
    buildMediaCacheKey({ ...base, mimeType: 'image/jpeg' })
  );
  assert.notEqual(buildMediaCacheKey(base), buildMediaCacheKey({ ...base, encInfo: { k: 'key' } }));
  // Two different encInfo objects with the same content produce the same key.
  assert.equal(
    buildMediaCacheKey({ ...base, encInfo: { k: 'key' } }),
    buildMediaCacheKey({ ...base, encInfo: { k: 'key' } })
  );
});

test('buildMediaCacheKey does not collide when a "|" moves between fields', async () => {
  const { buildMediaCacheKey } = await loadFresh();
  // A naive `${url}|${mimeType}` join would make these two inputs produce
  // the identical string "a|b|c" — the JSON-tuple encoding must not.
  assert.notEqual(
    buildMediaCacheKey({ url: 'a|b', mimeType: 'c' }),
    buildMediaCacheKey({ url: 'a', mimeType: 'b|c' })
  );
});

test('loadCachedMedia coalesces concurrent callers for the same key into one loader call', async () => {
  const { loadCachedMedia } = await loadFresh();
  let loaderCalls = 0;
  const blob = makeBlob(10);
  const loader = async () => {
    loaderCalls += 1;
    return blob;
  };

  const [a, b, c] = await Promise.all([
    loadCachedMedia('k1', loader),
    loadCachedMedia('k1', loader),
    loadCachedMedia('k1', loader),
  ]);

  assert.equal(loaderCalls, 1);
  assert.equal(a, blob);
  assert.equal(b, blob);
  assert.equal(c, blob);
});

test('a resolved load is served from cache without calling the loader again', async () => {
  const { loadCachedMedia, getCachedMedia } = await loadFresh();
  const blob = makeBlob(10);
  let loaderCalls = 0;
  await loadCachedMedia('k1', async () => {
    loaderCalls += 1;
    return blob;
  });
  assert.equal(loaderCalls, 1);
  assert.equal(getCachedMedia('k1'), blob);

  const second = await loadCachedMedia('k1', async () => {
    throw new Error('should never be called');
  });
  assert.equal(second, blob);
  assert.equal(loaderCalls, 1);
});

test('a rejected loader propagates to the caller and is retried on the next call', async () => {
  const { loadCachedMedia, getCachedMedia } = await loadFresh();
  let attempt = 0;
  const loader = async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('network error');
    return makeBlob(5);
  };

  await assert.rejects(loadCachedMedia('k1', loader), /network error/);
  assert.equal(getCachedMedia('k1'), undefined);

  const blob = await loadCachedMedia('k1', loader);
  assert.equal(attempt, 2);
  assert.equal(getCachedMedia('k1'), blob);
});

test('a loader that throws synchronously still rejects, releases its slot, and lets the next task run', async () => {
  const { loadCachedMedia } = await loadFresh({ maxConcurrentLoads: 1 });
  const started: string[] = [];

  // Note: no `async` here — this throws synchronously instead of returning
  // a rejected promise, which used to escape loadCachedMedia entirely and
  // leave the slot (and the queue) stuck.
  const throwingLoader = () => {
    started.push('throwing');
    throw new Error('boom');
  };

  const pThrowing = loadCachedMedia('throwing', throwingLoader);
  const pNext = loadCachedMedia('next', async () => {
    started.push('next');
    return makeBlob(1);
  });

  await assert.rejects(pThrowing, /boom/);
  await pNext;
  assert.deepEqual(started, ['throwing', 'next']);
});

test('never caches a blob larger than the per-entry cap, but still returns it to the caller', async () => {
  const { loadCachedMedia, getCachedMedia, getMediaCacheStats } = await loadFresh({
    maxEntryBytes: 5,
  });
  const bigBlob = makeBlob(10);
  const result = await loadCachedMedia('big', async () => bigBlob);
  assert.equal(result, bigBlob);
  assert.equal(getCachedMedia('big'), undefined);
  assert.deepEqual(getMediaCacheStats(), { entries: 0, bytes: 0 });
});

test('evicts the least-recently-used entry first once the byte cap is exceeded', async () => {
  const { loadCachedMedia, getCachedMedia, getMediaCacheStats } = await loadFresh({
    maxCacheBytes: 30,
    maxEntryBytes: 30,
  });

  await loadCachedMedia('k1', async () => makeBlob(10));
  await loadCachedMedia('k2', async () => makeBlob(10));
  await loadCachedMedia('k3', async () => makeBlob(10));
  assert.deepEqual(getMediaCacheStats(), { entries: 3, bytes: 30 });

  // Touch k1 so LRU order becomes k2 (oldest), k3, k1 (newest).
  assert.notEqual(getCachedMedia('k1'), undefined);

  await loadCachedMedia('k4', async () => makeBlob(10));

  // k2 was least-recently-used and gets evicted; k1, k3, k4 all survive.
  assert.equal(getCachedMedia('k2'), undefined);
  assert.notEqual(getCachedMedia('k1'), undefined);
  assert.notEqual(getCachedMedia('k3'), undefined);
  assert.notEqual(getCachedMedia('k4'), undefined);
  assert.deepEqual(getMediaCacheStats(), { entries: 3, bytes: 30 });
});

test('re-caching an existing key updates its byte accounting instead of double-counting', async () => {
  const { loadCachedMedia, getMediaCacheStats } = await loadFresh({
    maxCacheBytes: 100,
    maxEntryBytes: 100,
  });
  await loadCachedMedia('k1', async () => makeBlob(10));
  assert.deepEqual(getMediaCacheStats(), { entries: 1, bytes: 10 });

  // Force a fresh load of the same key that returns a differently-sized blob
  // — this can't happen through the public API alone (a cache hit skips the
  // loader), so drive it through a reject-then-retry cycle to exercise
  // setCacheEntry's "replace an existing entry" path.
  let attempt = 0;
  await assert.rejects(
    loadCachedMedia('will-fail-once', async () => {
      attempt += 1;
      throw new Error('boom');
    })
  );
  const blob20 = await loadCachedMedia('will-fail-once', async () => makeBlob(20));
  assert.equal(attempt, 1);
  assert.deepEqual(getMediaCacheStats(), { entries: 2, bytes: 30 });
  assert.equal(blob20.size, 20);
});

test('limits concurrent loads and runs the rest in FIFO order as capacity frees up', async () => {
  const { loadCachedMedia } = await loadFresh({ maxConcurrentLoads: 2 });
  const started: string[] = [];
  const gates = new Map<string, ReturnType<typeof deferred<Blob>>>();

  const makeLoader = (key: string) => async () => {
    started.push(key);
    const gate = deferred<Blob>();
    gates.set(key, gate);
    return gate.promise;
  };

  const p1 = loadCachedMedia('a', makeLoader('a'));
  const p2 = loadCachedMedia('b', makeLoader('b'));
  const p3 = loadCachedMedia('c', makeLoader('c'));
  const p4 = loadCachedMedia('d', makeLoader('d'));

  // Let the microtask queue settle so synchronously-queued starts happen.
  await flushMicrotasks();
  assert.deepEqual(started, ['a', 'b']);

  resolveGate(gates, 'a');
  await p1;
  await flushMicrotasks();
  assert.deepEqual(started, ['a', 'b', 'c']);

  resolveGate(gates, 'b');
  await p2;
  await flushMicrotasks();
  assert.deepEqual(started, ['a', 'b', 'c', 'd']);

  resolveGate(gates, 'c');
  resolveGate(gates, 'd');
  await Promise.all([p3, p4]);
});

test('a high-priority load starts immediately even while the normal queue is full', async () => {
  const { loadCachedMedia } = await loadFresh({ maxConcurrentLoads: 6, maxHighPriorityLoads: 2 });
  const started: string[] = [];
  const gates = new Map<string, ReturnType<typeof deferred<Blob>>>();

  const makeLoader = (key: string) => async () => {
    started.push(key);
    const gate = deferred<Blob>();
    gates.set(key, gate);
    return gate.promise;
  };

  // Fill the normal queue's 6 concurrent slots.
  const normalPromises = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map((key) =>
    loadCachedMedia(key, makeLoader(key))
  );
  await flushMicrotasks();
  assert.deepEqual(started, ['n1', 'n2', 'n3', 'n4', 'n5', 'n6']);

  // A high-priority load (e.g. the main viewer image) still starts right
  // away instead of waiting behind the 6 running normal loads.
  const high = loadCachedMedia('high', makeLoader('high'), { priority: 'high' });
  await flushMicrotasks();
  assert.deepEqual(started, ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'high']);

  resolveGate(gates, 'high');
  await high;
  normalPromises.forEach((_, i) => resolveGate(gates, `n${i + 1}`));
  await Promise.all(normalPromises);
});

test('a third high-priority load goes to the front of the queue once both high slots are busy', async () => {
  const { loadCachedMedia } = await loadFresh({ maxConcurrentLoads: 1, maxHighPriorityLoads: 2 });
  const started: string[] = [];
  const gates = new Map<string, ReturnType<typeof deferred<Blob>>>();

  const makeLoader = (key: string) => async () => {
    started.push(key);
    const gate = deferred<Blob>();
    gates.set(key, gate);
    return gate.promise;
  };

  // One normal-priority load occupies the (only) normal slot.
  const pNormal = loadCachedMedia('normal', makeLoader('normal'));
  await flushMicrotasks();
  assert.deepEqual(started, ['normal']);

  // Two high-priority loads both bypass the queue and start immediately.
  const pHigh1 = loadCachedMedia('high1', makeLoader('high1'), { priority: 'high' });
  const pHigh2 = loadCachedMedia('high2', makeLoader('high2'), { priority: 'high' });
  await flushMicrotasks();
  assert.deepEqual(started, ['normal', 'high1', 'high2']);

  // A queued normal-priority load waiting behind 'normal'.
  const pQueuedNormal = loadCachedMedia('queued-normal', makeLoader('queued-normal'));
  await flushMicrotasks();
  assert.deepEqual(started, ['normal', 'high1', 'high2']); // still queued, no free slot

  // A third high-priority load: both high slots are busy, so it must wait —
  // but it goes to the FRONT of the queue, ahead of 'queued-normal'.
  const pHigh3 = loadCachedMedia('high3', makeLoader('high3'), { priority: 'high' });
  await flushMicrotasks();
  assert.deepEqual(started, ['normal', 'high1', 'high2']);

  resolveGate(gates, 'normal');
  await pNormal;
  await flushMicrotasks();
  assert.deepEqual(started, ['normal', 'high1', 'high2', 'high3']);

  resolveGate(gates, 'high3');
  await pHigh3;
  await flushMicrotasks();
  assert.deepEqual(started, ['normal', 'high1', 'high2', 'high3', 'queued-normal']);

  resolveGate(gates, 'high1');
  resolveGate(gates, 'high2');
  resolveGate(gates, 'queued-normal');
  await Promise.all([pHigh1, pHigh2, pQueuedNormal]);
});

test('slots are released correctly as high- and normal-priority loads settle', async () => {
  const { loadCachedMedia, getMediaCacheStats } = await loadFresh({
    maxConcurrentLoads: 2,
    maxHighPriorityLoads: 1,
  });
  const started: string[] = [];
  const gates = new Map<string, ReturnType<typeof deferred<Blob>>>();
  const makeLoader = (key: string) => async () => {
    started.push(key);
    const gate = deferred<Blob>();
    gates.set(key, gate);
    return gate.promise;
  };

  const pn1 = loadCachedMedia('n1', makeLoader('n1'));
  const pn2 = loadCachedMedia('n2', makeLoader('n2'));
  const pn3 = loadCachedMedia('n3', makeLoader('n3')); // queued: both normal slots taken
  const pHigh1 = loadCachedMedia('high1', makeLoader('high1'), { priority: 'high' });
  // Exceeds the single high slot, so it queues at the front (ahead of n3).
  const pHigh2 = loadCachedMedia('high2', makeLoader('high2'), { priority: 'high' });
  await flushMicrotasks();
  assert.deepEqual(started, ['n1', 'n2', 'high1']);

  // Freeing a normal slot lets the front-of-queue 'high2' run next, ahead of
  // the normal-priority 'n3' still waiting behind it.
  resolveGate(gates, 'n1');
  await pn1;
  await flushMicrotasks();
  assert.deepEqual(started, ['n1', 'n2', 'high1', 'high2']);

  // Freeing the high slot does not by itself dequeue anything — queued
  // tasks only drain as normal slots free up.
  resolveGate(gates, 'high1');
  await pHigh1;
  await flushMicrotasks();
  assert.deepEqual(started, ['n1', 'n2', 'high1', 'high2']);

  resolveGate(gates, 'n2');
  await pn2;
  await flushMicrotasks();
  assert.deepEqual(started, ['n1', 'n2', 'high1', 'high2', 'n3']);

  resolveGate(gates, 'high2');
  resolveGate(gates, 'n3');
  await Promise.all([pHigh2, pn3]);
  assert.deepEqual(getMediaCacheStats().entries, 5);
});

test('clearMediaCache empties the cache and stops a slow load from resurrecting it', async () => {
  const { loadCachedMedia, getCachedMedia, getMediaCacheStats, clearMediaCache } =
    await loadFresh();

  await loadCachedMedia('k1', async () => makeBlob(10));
  assert.deepEqual(getMediaCacheStats(), { entries: 1, bytes: 10 });

  // A load that is in flight when the clear happens.
  const gate = deferred<Blob>();
  const slow = loadCachedMedia('slow', async () => gate.promise);

  clearMediaCache();
  assert.deepEqual(getMediaCacheStats(), { entries: 0, bytes: 0 });
  assert.equal(getCachedMedia('k1'), undefined);

  // The in-flight load still resolves for its original caller...
  gate.resolve(makeBlob(10));
  const resolved = await slow;
  assert.equal(resolved.size, 10);
  // ...but its result was not written back into the (cleared) cache.
  assert.equal(getCachedMedia('slow'), undefined);
  assert.deepEqual(getMediaCacheStats(), { entries: 0, bytes: 0 });
});

test('clearMediaCache cancels loads still waiting in the queue instead of leaving them pending', async () => {
  const { loadCachedMedia, clearMediaCache } = await loadFresh({ maxConcurrentLoads: 1 });
  const gateA = deferred<Blob>();
  let queuedLoaderCalled = false;

  const pa = loadCachedMedia('a', async () => gateA.promise);
  const pb = loadCachedMedia('b', async () => {
    queuedLoaderCalled = true;
    return makeBlob(1);
  });
  await Promise.resolve();

  clearMediaCache();
  await assert.rejects(pb);
  assert.equal(queuedLoaderCalled, false);

  // The already-running load is left alone and still settles normally.
  gateA.resolve(makeBlob(1));
  await pa;
});

test('a fresh key after clearMediaCache goes through the loader again', async () => {
  const { loadCachedMedia, clearMediaCache } = await loadFresh();
  let loaderCalls = 0;
  const loader = async () => {
    loaderCalls += 1;
    return makeBlob(5);
  };

  await loadCachedMedia('k1', loader);
  assert.equal(loaderCalls, 1);

  clearMediaCache();

  await loadCachedMedia('k1', loader);
  assert.equal(loaderCalls, 2);
});
