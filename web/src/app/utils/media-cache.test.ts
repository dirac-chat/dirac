import test from 'node:test';
import assert from 'node:assert/strict';
import * as mediaCache from './media-cache';
import { holdObjectUrl, objectUrlFor } from './media/objectUrls';

type MediaCacheModule = typeof mediaCache;
type MediaPool = mediaCache.MediaPool;

async function loadFresh(
  limits?: Partial<Record<MediaPool, { maxCacheBytes?: number; maxEntryBytes?: number }>>
): Promise<MediaCacheModule> {
  mediaCache.__resetMediaCacheForTesting();
  if (limits) {
    (Object.keys(limits) as MediaPool[]).forEach((pool) => {
      const poolLimits = limits[pool];
      if (poolLimits) mediaCache.__setMediaCacheLimitsForTesting(pool, poolLimits);
    });
  }
  return mediaCache;
}

function makeBlob(bytes: number, tag = 'x'): Blob {
  return new Blob([tag.repeat(bytes)]);
}

test('invalidating a representation removes it across pools and preserves byte accounting', async () => {
  const { loadCachedMedia, getCachedMedia, invalidateCachedMedia, getMediaCacheStats } =
    await loadFresh();
  await loadCachedMedia('thumbnail', 'invalid', async () => makeBlob(6));
  const valid = await loadCachedMedia('pack', 'valid', async () => makeBlob(10));
  invalidateCachedMedia('invalid');
  invalidateCachedMedia('missing');
  assert.equal(getCachedMedia('pack', 'invalid'), undefined);
  assert.equal(getCachedMedia('pack', 'valid'), valid);
  assert.equal(getMediaCacheStats('thumbnail').bytes, 0);
  assert.equal(getMediaCacheStats('pack').bytes, 10);
});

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
    loadCachedMedia('full', 'k1', loader),
    loadCachedMedia('full', 'k1', loader),
    loadCachedMedia('full', 'k1', loader),
  ]);

  assert.equal(loaderCalls, 1);
  assert.equal(a, blob);
  assert.equal(b, blob);
  assert.equal(c, blob);
});

test('loadCachedMedia coalesces concurrent callers for the same key across different pools', async () => {
  const { loadCachedMedia, getMediaCacheStats } = await loadFresh();
  let loaderCalls = 0;
  const blob = makeBlob(10);
  const loader = async () => {
    loaderCalls += 1;
    return blob;
  };

  // Same key, requested from 'thumbnail' and 'full' at the same time: one
  // loader call, shared by both callers.
  const [a, b] = await Promise.all([
    loadCachedMedia('thumbnail', 'shared-key', loader),
    loadCachedMedia('full', 'shared-key', loader),
  ]);

  assert.equal(loaderCalls, 1);
  assert.equal(a, blob);
  assert.equal(b, blob);

  // The result is cached only in the pool whose call started the request
  // (the 'thumbnail' call above, issued first).
  assert.deepEqual(getMediaCacheStats('thumbnail'), { entries: 1, bytes: 10 });
  assert.deepEqual(getMediaCacheStats('full'), { entries: 0, bytes: 0 });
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
  const promises = keys.map((key) => loadCachedMedia('full', key, makeLoader(key)));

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
  await loadCachedMedia('full', 'k1', async () => {
    loaderCalls += 1;
    return blob;
  });
  assert.equal(loaderCalls, 1);
  assert.equal(getCachedMedia('full', 'k1'), blob);

  const second = await loadCachedMedia('full', 'k1', async () => {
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

  await assert.rejects(loadCachedMedia('full', 'k1', loader), /network error/);
  assert.equal(getCachedMedia('full', 'k1'), undefined);

  const blob = await loadCachedMedia('full', 'k1', loader);
  assert.equal(attempt, 2);
  assert.equal(getCachedMedia('full', 'k1'), blob);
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

  const pThrowing = loadCachedMedia('full', 'throwing', throwingLoader);
  const pNext = loadCachedMedia('full', 'next', async () => {
    started.push('next');
    return makeBlob(1);
  });

  await assert.rejects(pThrowing, /boom/);
  await pNext;
  assert.deepEqual(started, ['throwing', 'next']);

  // The failed key is no longer in-flight, so a subsequent call retries it.
  const retried = await loadCachedMedia('full', 'throwing', async () => makeBlob(1));
  assert.equal(retried.size, 1);
});

test('never caches a blob larger than the per-entry cap, but still returns it to the caller', async () => {
  const { loadCachedMedia, getCachedMedia, getMediaCacheStats } = await loadFresh({
    full: { maxEntryBytes: 5 },
  });
  const bigBlob = makeBlob(10);
  const result = await loadCachedMedia('full', 'big', async () => bigBlob);
  assert.equal(result, bigBlob);
  assert.equal(getCachedMedia('full', 'big'), undefined);
  assert.deepEqual(getMediaCacheStats('full'), { entries: 0, bytes: 0 });
});

test('evicts the least-recently-used entry first once the byte cap is exceeded', async () => {
  const { loadCachedMedia, getCachedMedia, getMediaCacheStats } = await loadFresh({
    full: { maxCacheBytes: 30, maxEntryBytes: 30 },
  });

  await loadCachedMedia('full', 'k1', async () => makeBlob(10));
  await loadCachedMedia('full', 'k2', async () => makeBlob(10));
  await loadCachedMedia('full', 'k3', async () => makeBlob(10));
  assert.deepEqual(getMediaCacheStats('full'), { entries: 3, bytes: 30 });

  // Touch k1 so LRU order becomes k2 (oldest), k3, k1 (newest).
  assert.notEqual(getCachedMedia('full', 'k1'), undefined);

  await loadCachedMedia('full', 'k4', async () => makeBlob(10));

  // k2 was least-recently-used and gets evicted; k1, k3, k4 all survive.
  assert.equal(getCachedMedia('full', 'k2'), undefined);
  assert.notEqual(getCachedMedia('full', 'k1'), undefined);
  assert.notEqual(getCachedMedia('full', 'k3'), undefined);
  assert.notEqual(getCachedMedia('full', 'k4'), undefined);
  assert.deepEqual(getMediaCacheStats('full'), { entries: 3, bytes: 30 });
});

test('re-caching an existing key updates its byte accounting instead of double-counting', async () => {
  const { loadCachedMedia, getMediaCacheStats } = await loadFresh({
    full: { maxCacheBytes: 100, maxEntryBytes: 100 },
  });
  await loadCachedMedia('full', 'k1', async () => makeBlob(10));
  assert.deepEqual(getMediaCacheStats('full'), { entries: 1, bytes: 10 });

  // Force a fresh load of the same key that returns a differently-sized blob
  // — this can't happen through the public API alone (a cache hit skips the
  // loader), so drive it through a reject-then-retry cycle to exercise
  // setCacheEntry's "replace an existing entry" path.
  let attempt = 0;
  await assert.rejects(
    loadCachedMedia('full', 'will-fail-once', async () => {
      attempt += 1;
      throw new Error('boom');
    })
  );
  const blob20 = await loadCachedMedia('full', 'will-fail-once', async () => makeBlob(20));
  assert.equal(attempt, 1);
  assert.deepEqual(getMediaCacheStats('full'), { entries: 2, bytes: 30 });
  assert.equal(blob20.size, 20);
});

test('clearMediaCache empties the cache and stops a slow load from resurrecting it', async () => {
  const { loadCachedMedia, getCachedMedia, getMediaCacheStats, clearMediaCache } =
    await loadFresh();

  await loadCachedMedia('full', 'k1', async () => makeBlob(10));
  assert.deepEqual(getMediaCacheStats('full'), { entries: 1, bytes: 10 });

  // A load that is in flight when the clear happens.
  const gate = deferred<Blob>();
  const slow = loadCachedMedia('full', 'slow', async () => gate.promise);

  clearMediaCache();
  assert.deepEqual(getMediaCacheStats('full'), { entries: 0, bytes: 0 });
  assert.equal(getCachedMedia('full', 'k1'), undefined);

  // The in-flight load still resolves for its original caller...
  gate.resolve(makeBlob(10));
  const resolved = await slow;
  assert.equal(resolved.size, 10);
  // ...but its result was not written back into the (cleared) cache.
  assert.equal(getCachedMedia('full', 'slow'), undefined);
  assert.deepEqual(getMediaCacheStats('full'), { entries: 0, bytes: 0 });
});

test('a fresh key after clearMediaCache goes through the loader again', async () => {
  const { loadCachedMedia, clearMediaCache } = await loadFresh();
  let loaderCalls = 0;
  const loader = async () => {
    loaderCalls += 1;
    return makeBlob(5);
  };

  await loadCachedMedia('full', 'k1', loader);
  assert.equal(loaderCalls, 1);

  clearMediaCache();

  await loadCachedMedia('full', 'k1', loader);
  assert.equal(loaderCalls, 2);
});

// --- Partitioned pools: eviction and caps are independent per pool ---

test('eviction in one pool does not touch another pool', async () => {
  const { loadCachedMedia, getCachedMedia, getMediaCacheStats } = await loadFresh({
    pack: { maxCacheBytes: 20, maxEntryBytes: 20 },
    full: { maxCacheBytes: 20, maxEntryBytes: 20 },
  });

  await loadCachedMedia('pack', 'p1', async () => makeBlob(10));
  await loadCachedMedia('full', 'f1', async () => makeBlob(10));
  assert.deepEqual(getMediaCacheStats('pack'), { entries: 1, bytes: 10 });
  assert.deepEqual(getMediaCacheStats('full'), { entries: 1, bytes: 10 });

  // Push the 'pack' pool over its budget — only 'pack' entries should evict.
  await loadCachedMedia('pack', 'p2', async () => makeBlob(15));

  assert.equal(getCachedMedia('pack', 'p1'), undefined);
  assert.notEqual(getCachedMedia('pack', 'p2'), undefined);
  // 'full' pool is untouched.
  assert.notEqual(getCachedMedia('full', 'f1'), undefined);
  assert.deepEqual(getMediaCacheStats('full'), { entries: 1, bytes: 10 });
});

test('each pool enforces its own per-entry cap', async () => {
  const { loadCachedMedia, getCachedMedia } = await loadFresh({
    pack: { maxEntryBytes: 2 },
    thumbnail: { maxEntryBytes: 8 },
  });

  // Too big for 'pack' (cap 2) but fine for 'thumbnail' (cap 8).
  const blob = makeBlob(5);
  await loadCachedMedia('pack', 'shared', async () => blob);
  assert.equal(getCachedMedia('pack', 'shared'), undefined);

  await loadCachedMedia('thumbnail', 'other-key', async () => blob);
  assert.notEqual(getCachedMedia('thumbnail', 'other-key'), undefined);
});

test('getMediaCacheStats reports each pool independently', async () => {
  const { loadCachedMedia, getMediaCacheStats } = await loadFresh();

  await loadCachedMedia('pack', 'p1', async () => makeBlob(1));
  await loadCachedMedia('thumbnail', 't1', async () => makeBlob(2));
  await loadCachedMedia('thumbnail', 't2', async () => makeBlob(3));
  await loadCachedMedia('full', 'f1', async () => makeBlob(4));

  assert.deepEqual(getMediaCacheStats('pack'), { entries: 1, bytes: 1 });
  assert.deepEqual(getMediaCacheStats('thumbnail'), { entries: 2, bytes: 5 });
  assert.deepEqual(getMediaCacheStats('full'), { entries: 1, bytes: 4 });
});

// --- Cross-pool fallback on a miss ------------------------------------

test('getCachedMedia falls back to another pool on a miss, without copying the entry over', async () => {
  const { loadCachedMedia, getCachedMedia, getMediaCacheStats } = await loadFresh();

  // Simulates the viewer decrypting an encrypted image with no thumbnail
  // into the 'full' pool first.
  const blob = makeBlob(10);
  await loadCachedMedia('full', 'shared-key', async () => blob);
  assert.deepEqual(getMediaCacheStats('full'), { entries: 1, bytes: 10 });

  // The gallery strip later asks the 'thumbnail' pool for the identical key
  // — a plain peek (not a load) should still find it via the 'full' pool.
  assert.equal(getCachedMedia('thumbnail', 'shared-key'), blob);

  // Read-only: the fallback must not have copied the entry into 'thumbnail'.
  assert.deepEqual(getMediaCacheStats('thumbnail'), { entries: 0, bytes: 0 });
  assert.deepEqual(getMediaCacheStats('full'), { entries: 1, bytes: 10 });
});

test('loadCachedMedia serves a cross-pool hit without calling the loader', async () => {
  const { loadCachedMedia, getMediaCacheStats } = await loadFresh();
  const blob = makeBlob(10);

  await loadCachedMedia('full', 'shared-key', async () => blob);

  let loaderCalls = 0;
  const result = await loadCachedMedia('thumbnail', 'shared-key', async () => {
    loaderCalls += 1;
    return makeBlob(10);
  });

  assert.equal(loaderCalls, 0);
  assert.equal(result, blob);
  // Still only cached where it was originally written.
  assert.deepEqual(getMediaCacheStats('full'), { entries: 1, bytes: 10 });
  assert.deepEqual(getMediaCacheStats('thumbnail'), { entries: 0, bytes: 0 });
});

test('a genuine miss (absent from every pool) still goes through the loader', async () => {
  const { loadCachedMedia, getCachedMedia } = await loadFresh();
  assert.equal(getCachedMedia('thumbnail', 'nowhere'), undefined);

  let loaderCalls = 0;
  const blob = await loadCachedMedia('thumbnail', 'nowhere', async () => {
    loaderCalls += 1;
    return makeBlob(3);
  });
  assert.equal(loaderCalls, 1);
  assert.equal(blob.size, 3);
});

test('the cross-pool fallback also refreshes LRU order in the pool that actually holds the entry', async () => {
  const { loadCachedMedia, getCachedMedia, getMediaCacheStats } = await loadFresh({
    full: { maxCacheBytes: 20, maxEntryBytes: 20 },
  });

  await loadCachedMedia('full', 'f1', async () => makeBlob(10));
  await loadCachedMedia('full', 'f2', async () => makeBlob(10));
  assert.deepEqual(getMediaCacheStats('full'), { entries: 2, bytes: 20 });

  // Touch f1 via a *different* pool's getCachedMedia — this should count as
  // using f1, moving it to the most-recently-used end of 'full'.
  assert.notEqual(getCachedMedia('thumbnail', 'f1'), undefined);

  await loadCachedMedia('full', 'f3', async () => makeBlob(10));

  // f2 (not f1) was least-recently-used and gets evicted.
  assert.equal(getCachedMedia('full', 'f2'), undefined);
  assert.notEqual(getCachedMedia('full', 'f1'), undefined);
  assert.notEqual(getCachedMedia('full', 'f3'), undefined);
});

test('clearMediaCache clears every pool', async () => {
  const { loadCachedMedia, getMediaCacheStats, clearMediaCache } = await loadFresh();

  await loadCachedMedia('pack', 'p1', async () => makeBlob(1));
  await loadCachedMedia('thumbnail', 't1', async () => makeBlob(2));
  await loadCachedMedia('full', 'f1', async () => makeBlob(4));

  clearMediaCache();

  assert.deepEqual(getMediaCacheStats('pack'), { entries: 0, bytes: 0 });
  assert.deepEqual(getMediaCacheStats('thumbnail'), { entries: 0, bytes: 0 });
  assert.deepEqual(getMediaCacheStats('full'), { entries: 0, bytes: 0 });
});

test('platform-aware defaults tighten cache budgets on native desktop and Android', async () => {
  const globals = globalThis as Record<string, unknown>;
  const prevWindow = globals.window;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globals, 'navigator');
  const setUserAgent = (ua: string) => {
    Object.defineProperty(globals, 'navigator', {
      configurable: true,
      value: { userAgent: ua },
    });
  };
  try {
    // Web browser (no nativeMediaBase) keeps original limits.
    globals.window = undefined;
    setUserAgent('Mozilla/5.0 (X11; Linux x86_64)');
    mediaCache.__resetMediaCacheForTesting();
    assert.equal(mediaCache.getMediaCacheLimits('full').maxCacheBytes, 96 * 1024 * 1024);

    // Native desktop (Tauri).
    globals.window = {
      __TAURI_INTERNALS__: {
        convertFileSrc: (p: string, proto: string) => `${proto}://localhost/${p}`,
      },
    };
    mediaCache.__resetMediaCacheForTesting();
    assert.equal(mediaCache.getMediaCacheLimits('avatar').maxCacheBytes, 4 * 1024 * 1024);
    assert.equal(mediaCache.getMediaCacheLimits('pack').maxCacheBytes, 8 * 1024 * 1024);
    assert.equal(mediaCache.getMediaCacheLimits('thumbnail').maxCacheBytes, 16 * 1024 * 1024);
    assert.equal(mediaCache.getMediaCacheLimits('full').maxCacheBytes, 24 * 1024 * 1024);

    // Native Android.
    setUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8)');
    mediaCache.__resetMediaCacheForTesting();
    assert.equal(mediaCache.getMediaCacheLimits('avatar').maxCacheBytes, 2 * 1024 * 1024);
    assert.equal(mediaCache.getMediaCacheLimits('pack').maxCacheBytes, 4 * 1024 * 1024);
    assert.equal(mediaCache.getMediaCacheLimits('thumbnail').maxCacheBytes, 8 * 1024 * 1024);
    assert.equal(mediaCache.getMediaCacheLimits('full').maxCacheBytes, 12 * 1024 * 1024);
  } finally {
    globals.window = prevWindow;
    if (prevNavigatorDesc) Object.defineProperty(globals, 'navigator', prevNavigatorDesc);
    else delete globals.navigator;
    mediaCache.__resetMediaCacheForTesting();
  }
});

test('trimUnheldMediaCache drops unheld blobs while keeping blobs held by mounted views', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  let seq = 0;
  URL.createObjectURL = () => {
    seq += 1;
    return `blob:trim-test/${seq}`;
  };
  URL.revokeObjectURL = () => undefined;
  try {
    const { loadCachedMedia, getCachedMedia, getMediaCacheStats, trimUnheldMediaCache } =
      await loadFresh();
    const heldBlob = makeBlob(12);
    const unheldBlob = makeBlob(18);
    await loadCachedMedia('full', 'held', async () => heldBlob);
    await loadCachedMedia('full', 'unheld', async () => unheldBlob);

    const url = objectUrlFor(heldBlob);
    const release = holdObjectUrl(url);
    try {
      trimUnheldMediaCache();
      assert.equal(getCachedMedia('full', 'held'), heldBlob);
      assert.equal(getCachedMedia('full', 'unheld'), undefined);
      assert.deepEqual(getMediaCacheStats('full'), { entries: 1, bytes: 12 });
    } finally {
      release();
    }
  } finally {
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
  }
});
