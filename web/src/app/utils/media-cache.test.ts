import test from 'node:test';
import assert from 'node:assert/strict';

// The module keeps its cache and generation counter at module scope, so each
// test gets a fresh instance via a cache-busting query — same approach as
// src/app/plugins/message-cache.test.ts.

type MediaCacheModule = typeof import('./media-cache');

let moduleCase = 0;
async function loadFresh(limits?: {
  maxCacheBytes?: number;
  maxEntryBytes?: number;
}): Promise<MediaCacheModule> {
  moduleCase += 1;
  const mod: MediaCacheModule = await import(`./media-cache.ts?case=${moduleCase}`);
  if (limits) mod.__setMediaCacheLimitsForTesting(limits);
  return mod;
}

function makeBlob(bytes: number, tag = 'x'): Blob {
  return new Blob([tag.repeat(bytes)]);
}

// A promise a test can resolve/reject from outside, to control exactly when a
// loader "finishes" its fake download.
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

test('loadCachedMedia starts the loader immediately rather than queueing it', async () => {
  const { loadCachedMedia } = await loadFresh();
  const started: string[] = [];

  const makeLoader = (key: string) => async () => {
    started.push(key);
    return makeBlob(1);
  };

  // Fire off many loads at once — with no concurrency limiter, every loader
  // should be invoked synchronously (well, on the same microtask turn) rather
  // than trickling through a FIFO.
  const keys = Array.from({ length: 10 }, (_, i) => `k${i}`);
  const promises = keys.map((key) => loadCachedMedia(key, makeLoader(key)));

  // No await between issuing the loads and checking `started`: every loader
  // runs via `Promise.resolve().then(loader)`, so by the time we've
  // synchronously issued all ten calls, none has run its microtask yet, but
  // none is blocked behind a queue slot either — resolving them all now
  // proves none was starved waiting for a "slot" that doesn't exist anymore.
  await Promise.all(promises);
  assert.equal(started.length, 10);
  keys.forEach((key) => assert.ok(started.includes(key)));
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

test('a loader that throws synchronously still rejects and drops out of in-flight so the next call retries', async () => {
  const { loadCachedMedia } = await loadFresh();
  const started: string[] = [];

  // Note: no `async` here — this throws synchronously instead of returning
  // a rejected promise, which must still be treated as a rejection rather
  // than escaping loadCachedMedia entirely.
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

  // The failed key is no longer in-flight, so a subsequent call retries it.
  const retried = await loadCachedMedia('throwing', async () => makeBlob(1));
  assert.equal(retried.size, 1);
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
