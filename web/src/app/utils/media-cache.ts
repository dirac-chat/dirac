// In-memory cache for decrypted/downloaded media Blobs, shared across every
// consumer that displays the same underlying resource (a timeline image, the
// image-viewer main view, its thumbnail strip, and the emoji/sticker board).
// Nothing here ever touches disk: entries live only in this module's memory
// and are gone on reload or on clearMediaCache() at logout. (Pack media also
// gets an on-disk tier — see ./pack-media-store — but that sits *behind*
// this module, not inside it.)
//
// Two problems solved together:
//  - Duplicate work: opening the gallery on an image already shown in the
//    timeline used to redecrypt it. Callers that resolve to the same cache
//    key (see buildMediaCacheKey) share one in-flight request and, once
//    settled, the cached Blob.
//  - Memory growth: a byte-bounded LRU keeps total cached bytes under a cap,
//    evicting the least-recently-used entry first; any single Blob larger
//    than the per-entry limit is simply never cached (still returned to the
//    caller, just not retained) so a handful of large originals can't blow
//    the budget on their own.
//
// Partitioned pools: rather than one shared LRU, there are four independent
// pools — each with its own byte budget, per-entry cap and eviction order —
// so a burst of one kind of media (say, scrolling a big emoji pack) can never
// evict a different kind (say, timeline image thumbnails) that has nothing to
// do with it:
//  - 'avatar': user/room avatar previews (session-scoped keys).
//  - 'pack': emoji-board items, sticker items, pack avatar icons.
//  - 'thumbnail': timeline tiles rendered from a thumbnail_file/server
//    thumbnail, and the image-viewer's neighbor-thumbnail strip.
//  - 'full': the image-viewer's main image, and timeline tiles that fall
//    back to the original (no usable thumbnail).
//
// Coalescing is per *key*, across pools: two callers asking for the same key
// from different pools (e.g. a timeline tile's thumbnail request and the
// viewer's full-image request briefly overlapping) still share one in-flight
// loader call — there's no reason to download the same bytes twice just
// because the two callers categorize the result differently. The resolved
// Blob is cached in whichever pool's call *started* the request (the one
// that won the race to populate the in-flight map), not in every pool that
// asked for it. This is the simpler of the two reasonable choices (the other
// being "cache in both"): a request that loses the coalescing race and later
// asks again for the same key, from a different pool, after the winner's
// result already left the in-flight map, will simply re-run the loader. That
// only happens for genuinely concurrent cross-pool requests for the same
// key, which is rare, and re-fetching is cheap next to the complexity of
// keeping two independent LRUs in sync for one shared entry.
//
// That in-flight coalescing only covers requests that overlap in time. Two
// callers for the same key that are *not* concurrent — e.g. the viewer
// decrypts an encrypted image into the 'full' pool, and only afterward does
// the gallery strip ask for the identical key from the 'thumbnail' pool
// because the image has no separate thumbnail — would otherwise each pay for
// their own download/decrypt of byte-identical content. getCachedMedia (and
// therefore loadCachedMedia, which calls it first) closes that gap: a miss
// in the requested pool falls back to checking every other pool for the same
// key before giving up. The fallback is read-only — found Blobs are returned
// as-is and are *not* copied into the requesting pool, so each pool's byte
// budget still only ever accounts for what it fetched itself; the tradeoff
// is that the same bytes can be double-counted across two pools' budgets
// (cheap: it's a shared reference to the same Blob, not a duplicate copy),
// which is preferable to the complexity of splitting an entry's ownership
// between pools or copying it (and thereby evicting unrelated entries) just
// to make the accounting single-owner.
//
// There is deliberately no concurrency limiter here: loadCachedMedia() starts
// its loader immediately. The browser's own per-origin connection scheduling
// already handles parallelism for the underlying fetches; an application-level
// cap on top of that only added latency (every load past the cap sat idle
// behind others) without a demonstrated benefit.

import { nativeMediaBase } from './media/mediaClient';
import { isBlobHeld } from './media/objectUrls';

export type MediaPool = 'pack' | 'thumbnail' | 'full' | 'avatar';

type PoolLimits = {
  maxCacheBytes: number;
  maxEntryBytes: number;
};

const WEB_DEFAULT_LIMITS: Record<MediaPool, PoolLimits> = {
  avatar: { maxCacheBytes: 16 * 1024 * 1024, maxEntryBytes: 2 * 1024 * 1024 },
  pack: { maxCacheBytes: 32 * 1024 * 1024, maxEntryBytes: 2 * 1024 * 1024 },
  thumbnail: { maxCacheBytes: 48 * 1024 * 1024, maxEntryBytes: 8 * 1024 * 1024 },
  full: { maxCacheBytes: 96 * 1024 * 1024, maxEntryBytes: 24 * 1024 * 1024 },
};

// Native (Tauri Desktop / Android) already caches decrypted media on disk in
// the Rust backend, so the in-memory JS cache only needs a much smaller working
// set to absorb immediate remounts.
const NATIVE_DESKTOP_LIMITS: Record<MediaPool, PoolLimits> = {
  avatar: { maxCacheBytes: 4 * 1024 * 1024, maxEntryBytes: 2 * 1024 * 1024 },
  pack: { maxCacheBytes: 8 * 1024 * 1024, maxEntryBytes: 2 * 1024 * 1024 },
  thumbnail: { maxCacheBytes: 16 * 1024 * 1024, maxEntryBytes: 8 * 1024 * 1024 },
  full: { maxCacheBytes: 24 * 1024 * 1024, maxEntryBytes: 12 * 1024 * 1024 },
};

const NATIVE_ANDROID_LIMITS: Record<MediaPool, PoolLimits> = {
  avatar: { maxCacheBytes: 2 * 1024 * 1024, maxEntryBytes: 1 * 1024 * 1024 },
  pack: { maxCacheBytes: 4 * 1024 * 1024, maxEntryBytes: 2 * 1024 * 1024 },
  thumbnail: { maxCacheBytes: 8 * 1024 * 1024, maxEntryBytes: 4 * 1024 * 1024 },
  full: { maxCacheBytes: 12 * 1024 * 1024, maxEntryBytes: 6 * 1024 * 1024 },
};

const isAndroidAgent = (): boolean => /Android/i.test(globalThis.navigator?.userAgent ?? '');

const defaultLimitsForPlatform = (): Record<MediaPool, PoolLimits> => {
  if (!nativeMediaBase()) return WEB_DEFAULT_LIMITS;
  return isAndroidAgent() ? NATIVE_ANDROID_LIMITS : NATIVE_DESKTOP_LIMITS;
};

export type MediaCacheKeyInput = {
  scope?: string;
  // The fully-resolved media URL (post mxcUrlToHttp) — this already encodes
  // width/height/resizeMethod/auth-mode, since those change the request path
  // or query string. Two callers that resolve to the same URL are asking for
  // byte-identical content.
  url: string;
  mimeType?: string;
  // Encrypted-file info (browser-encrypt-attachment's EncryptedAttachmentInfo
  // or the Matrix IEncryptedFile shape) when the media is E2EE. Kept as
  // `unknown` here so this module has no dependency on either type.
  encInfo?: unknown;
};

// JSON-encoded as a tuple (rather than delimiter-joined) so a `|` occurring
// inside a URL or mimeType can never collide with the field separator or
// with a shifted value in an adjacent field.
export const buildMediaCacheKey = ({ url, mimeType, encInfo, scope }: MediaCacheKeyInput): string =>
  JSON.stringify(
    scope
      ? [url, mimeType ?? null, encInfo ?? null, scope]
      : [url, mimeType ?? null, encInfo ?? null]
  );

type CacheEntry = {
  blob: Blob;
  bytes: number;
};

type Pool = {
  // Map iteration order is insertion order; re-inserting a touched key
  // (delete then set) moves it to the most-recently-used end, so the least-
  // recently touched entry is always first when eviction walks from the
  // front.
  cache: Map<string, CacheEntry>;
  totalBytes: number;
  limits: PoolLimits;
};

const makePool = (pool: MediaPool): Pool => ({
  cache: new Map(),
  totalBytes: 0,
  limits: { ...defaultLimitsForPlatform()[pool] },
});

const pools: Record<MediaPool, Pool> = {
  avatar: makePool('avatar'),
  pack: makePool('pack'),
  thumbnail: makePool('thumbnail'),
  full: makePool('full'),
};

// In-flight requests are keyed by cache key alone (not pool) — see the
// cross-pool coalescing note above.
const inFlight = new Map<string, Promise<Blob>>();

// Bumped on every clearMediaCache() call. A loader started before a clear
// checks its captured generation before writing back into the cache, so a
// slow request that resolves after logout can't resurrect a cache entry.
let generation = 0;

// Test-only hook: production code should rely on the defaults above.
export const __setMediaCacheLimitsForTesting = (
  pool: MediaPool,
  limits: { maxCacheBytes?: number; maxEntryBytes?: number }
): void => {
  const p = pools[pool];
  if (typeof limits.maxCacheBytes === 'number') p.limits.maxCacheBytes = limits.maxCacheBytes;
  if (typeof limits.maxEntryBytes === 'number') p.limits.maxEntryBytes = limits.maxEntryBytes;
};

const touch = (pool: Pool, key: string, entry: CacheEntry): void => {
  pool.cache.delete(key);
  pool.cache.set(key, entry);
};

const evictIfNeeded = (pool: Pool): void => {
  while (pool.totalBytes > pool.limits.maxCacheBytes && pool.cache.size > 0) {
    const oldestKey = pool.cache.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    const entry = pool.cache.get(oldestKey);
    pool.cache.delete(oldestKey);
    // eslint-disable-next-line no-param-reassign
    if (entry) pool.totalBytes -= entry.bytes;
  }
};

const setCacheEntry = (pool: Pool, key: string, blob: Blob): void => {
  // Never cache anything above the per-entry cap — a handful of huge
  // originals would otherwise dominate (and constantly evict) the LRU.
  if (blob.size > pool.limits.maxEntryBytes) return;
  const existing = pool.cache.get(key);
  // eslint-disable-next-line no-param-reassign
  if (existing) pool.totalBytes -= existing.bytes;
  const entry: CacheEntry = { blob, bytes: blob.size };
  pool.cache.set(key, entry);
  // eslint-disable-next-line no-param-reassign
  pool.totalBytes += entry.bytes;
  evictIfNeeded(pool);
};

// Search order for the cross-pool fallback in getCachedMedia below. The
// order is arbitrary among pools other than the one actually requested —
// there's exactly one entry for a given key across all pools at any time
// (see the coalescing note above), so at most one of these ever matches.
const ALL_POOLS: MediaPool[] = ['pack', 'thumbnail', 'full', 'avatar'];

/** Remove a representation that the browser could not decode. */
export const invalidateCachedMedia = (key: string): void => {
  ALL_POOLS.forEach((pool) => {
    const entry = pools[pool].cache.get(key);
    if (entry) {
      pools[pool].cache.delete(key);
      pools[pool].totalBytes -= entry.bytes;
    }
  });
};

/**
 * Peek at a cached Blob in `pool` without triggering a load. Touches LRU
 * order. On a miss in `pool`, falls back to checking every other pool for
 * the same key (see the cross-pool fallback note in the module header) —
 * still without triggering a load, and without copying the Blob into `pool`.
 */
export const getCachedMedia = (pool: MediaPool, key: string): Blob | undefined => {
  const p = pools[pool];
  const entry = p.cache.get(key);
  if (entry) {
    touch(p, key, entry);
    return entry.blob;
  }

  const hit = ALL_POOLS.filter((otherPool) => otherPool !== pool)
    .map((otherPool) => ({ otherPool, entry: pools[otherPool].cache.get(key) }))
    .find(
      (candidate): candidate is { otherPool: MediaPool; entry: CacheEntry } => !!candidate.entry
    );
  if (!hit) return undefined;
  touch(pools[hit.otherPool], key, hit.entry);
  return hit.entry.blob;
};

/**
 * Resolve `key` to a Blob from `pool`'s LRU, using the cache when present —
 * including a hit in a *different* pool for the same key (see getCachedMedia
 * above and the cross-pool fallback note in the module header) — and
 * coalescing concurrent callers for the same key — across every pool, not
 * just this one — into a single `loader()` call (see the module header for
 * why). Otherwise `loader` is started immediately — there is no queue or
 * concurrency limit here; the browser's own connection scheduling handles
 * parallelism. The resolved Blob is cached in `pool` (subject to `pool`'s
 * per-entry size cap) for next time. `loader` is only ever invoked once per
 * outstanding request for a key across all pools; a rejected load is dropped
 * from the in-flight map so the next call retries.
 *
 * `loader` is wrapped so a *synchronous* throw is treated the same as a
 * rejected promise: the caller still gets a rejection.
 */
export const loadCachedMedia = (
  pool: MediaPool,
  key: string,
  loader: () => Promise<Blob>
): Promise<Blob> => {
  const cached = getCachedMedia(pool, key);
  if (cached) return Promise.resolve(cached);

  const existing = inFlight.get(key);
  if (existing) return existing;

  const startGeneration = generation;
  const p = pools[pool];

  // `Promise.resolve().then(loader)` instead of calling `loader()` directly:
  // if `loader` throws synchronously (rather than returning a rejected
  // promise), this still turns it into a rejection that flows through the
  // same .then()/.catch() below instead of escaping synchronously.
  const promise = Promise.resolve()
    .then(loader)
    .then((blob) => {
      if (generation === startGeneration) setCacheEntry(p, key, blob);
      return blob;
    });

  inFlight.set(key, promise);
  const clearInFlight = () => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  };
  // Never let a rejected loader promise become an unhandled rejection here —
  // callers still observe it through the returned promise.
  promise.then(clearInFlight, clearInFlight);

  return promise;
};

export const getMediaCacheStats = (pool: MediaPool): { entries: number; bytes: number } => {
  const p = pools[pool];
  return { entries: p.cache.size, bytes: p.totalBytes };
};

export const getMediaCacheLimits = (pool: MediaPool): PoolLimits => ({ ...pools[pool].limits });

/**
 * Drops the cached photos and videos whose Blob no mounted view holds
 * (`objectUrls.ts`). Avatars, emoji and stickers stay: they are small, and
 * their views hold them in other ways.
 */
export const trimUnheldMediaCache = (): void => {
  (['thumbnail', 'full'] as const).forEach((poolName) => {
    const p = pools[poolName];
    p.cache.forEach((entry, key) => {
      if (!isBlobHeld(entry.blob)) {
        p.cache.delete(key);
        p.totalBytes -= entry.bytes;
      }
    });
  });
};

// How long the app stays hidden before its cache is trimmed: a look at
// another app costs nothing on return.
export const HIDDEN_TRIM_DELAY_MS = 60_000;

// Only in the apps, whose backend has the files on disk: a browser would have
// to download them again after every switch of tabs.
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  let trimTimer: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener('visibilitychange', () => {
    clearTimeout(trimTimer);
    if (document.visibilityState !== 'hidden' || !nativeMediaBase()) return;
    trimTimer = setTimeout(trimUnheldMediaCache, HIDDEN_TRIM_DELAY_MS);
  });
}

// A validated disk hit must be usable even if a slower network load is already
// in flight. The caller checks its session generation before promoting it.
export const cacheMedia = (pool: MediaPool, key: string, blob: Blob): void => {
  setCacheEntry(pools[pool], key, blob);
};

/**
 * Drop every cached Blob (in every pool) and all in-flight bookkeeping.
 * Called from the same logout/clear sites as clearMessageCache() — decrypted
 * media must not survive a logout in memory any longer than necessary.
 *
 * Loads already running are left to finish rather than aborted mid-flight;
 * the generation check in loadCachedMedia() just stops their result from
 * being written back into the (now-cleared) cache.
 */
export const clearMediaCache = (): void => {
  generation += 1;
  (Object.keys(pools) as MediaPool[]).forEach((pool) => {
    const p = pools[pool];
    p.cache.clear();
    p.totalBytes = 0;
  });
  inFlight.clear();
};

export const __resetMediaCacheForTesting = (): void => {
  clearMediaCache();
  const defaults = defaultLimitsForPlatform();
  (Object.keys(pools) as MediaPool[]).forEach((pool) => {
    pools[pool].limits = { ...defaults[pool] };
  });
};
