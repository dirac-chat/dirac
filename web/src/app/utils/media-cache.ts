// In-memory cache for decrypted/downloaded media Blobs, shared across every
// consumer that displays the same underlying resource (a timeline image, the
// image-viewer main view, and its thumbnail strip). Nothing here ever touches
// disk: entries live only in this module's memory and are gone on reload or
// on clearMediaCache() at logout.
//
// Three problems solved together:
//  - Concurrency: every ImageContent instance used to fetch+decrypt
//    independently with no cap, so a room full of images could fire dozens of
//    parallel downloads. loadCachedMedia() queues loaders through a small
//    FIFO with a concurrency limit. A small number of `priority: 'high'`
//    loads (the image the user is actually looking at, e.g. the image-viewer
//    main view) can bypass that queue entirely so they never wait behind
//    background thumbnails — see loadCachedMedia below.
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
// IMPORTANT: a `loader` passed to loadCachedMedia() must never itself await
// loadCachedMedia() for a *different* key. Both the normal queue and the
// high-priority slots are capped, so a loader that blocks on another queued
// load can deadlock the queue (its own slot stays occupied while it waits
// for a slot that will never free).

export const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_ENTRY_BYTES = 24 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_LOADS = 6;
export const DEFAULT_MAX_HIGH_PRIORITY_LOADS = 2;

export type MediaLoadPriority = 'high' | 'normal';

export type LoadCachedMediaOptions = {
  // 'high' is for the media the user is directly looking at right now (the
  // image-viewer main image). It bypasses the normal FIFO: up to
  // `maxHighPriorityLoads` high-priority loads run immediately regardless of
  // how many normal loads are in flight; beyond that cap, the load is placed
  // at the FRONT of the normal queue instead of the back. Everything else
  // (timeline autoload, gallery-strip thumbnails) should stay 'normal', the
  // default.
  priority?: MediaLoadPriority;
};

export type MediaCacheKeyInput = {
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
export const buildMediaCacheKey = ({ url, mimeType, encInfo }: MediaCacheKeyInput): string =>
  JSON.stringify([url, mimeType ?? null, encInfo ?? null]);

type CacheEntry = {
  blob: Blob;
  bytes: number;
};

type QueueTask = {
  // Actually kicks off the loader (only called once capacity is available).
  start: () => void;
  // Settles the pending promise without ever invoking the loader — used to
  // drain not-yet-started tasks on clearMediaCache().
  cancel: (reason: unknown) => void;
};

// Map iteration order is insertion order; re-inserting a touched key (delete
// then set) moves it to the most-recently-used end, so the least-recently
// touched entry is always first when eviction walks from the front.
const cache = new Map<string, CacheEntry>();
let totalBytes = 0;

const inFlight = new Map<string, Promise<Blob>>();

// Shared FIFO for normal-priority loads and for high-priority loads that
// couldn't get an immediate slot (see loadCachedMedia). `activeCount` /
// `maxConcurrentLoads` gate how fast this queue drains, regardless of a
// queued task's priority.
const queue: QueueTask[] = [];
let activeCount = 0;

// High-priority loads that started immediately, bypassing `queue` entirely.
// Tracked separately from `activeCount` so a burst of high-priority loads
// can run alongside a full normal queue instead of waiting behind it.
let activeHighPriorityCount = 0;

// Bumped on every clearMediaCache() call. A loader started before a clear
// checks its captured generation before writing back into the cache, so a
// slow request that resolves after logout can't resurrect a cache entry.
let generation = 0;

let maxCacheBytes = DEFAULT_MAX_CACHE_BYTES;
let maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES;
let maxConcurrentLoads = DEFAULT_MAX_CONCURRENT_LOADS;
let maxHighPriorityLoads = DEFAULT_MAX_HIGH_PRIORITY_LOADS;

// Test-only hook: production code should rely on the defaults above.
export const __setMediaCacheLimitsForTesting = (limits: {
  maxCacheBytes?: number;
  maxEntryBytes?: number;
  maxConcurrentLoads?: number;
  maxHighPriorityLoads?: number;
}): void => {
  if (typeof limits.maxCacheBytes === 'number') maxCacheBytes = limits.maxCacheBytes;
  if (typeof limits.maxEntryBytes === 'number') maxEntryBytes = limits.maxEntryBytes;
  if (typeof limits.maxConcurrentLoads === 'number') maxConcurrentLoads = limits.maxConcurrentLoads;
  if (typeof limits.maxHighPriorityLoads === 'number') {
    maxHighPriorityLoads = limits.maxHighPriorityLoads;
  }
};

const touch = (key: string, entry: CacheEntry): void => {
  cache.delete(key);
  cache.set(key, entry);
};

const evictIfNeeded = (): void => {
  while (totalBytes > maxCacheBytes && cache.size > 0) {
    const oldestKey = cache.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    const entry = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (entry) totalBytes -= entry.bytes;
  }
};

const setCacheEntry = (key: string, blob: Blob): void => {
  // Never cache anything above the per-entry cap — a handful of huge
  // originals would otherwise dominate (and constantly evict) the LRU.
  if (blob.size > maxEntryBytes) return;
  const existing = cache.get(key);
  if (existing) totalBytes -= existing.bytes;
  const entry: CacheEntry = { blob, bytes: blob.size };
  cache.set(key, entry);
  totalBytes += entry.bytes;
  evictIfNeeded();
};

/** Peek at a cached Blob without triggering a load. Touches LRU order. */
export const getCachedMedia = (key: string): Blob | undefined => {
  const entry = cache.get(key);
  if (!entry) return undefined;
  touch(key, entry);
  return entry.blob;
};

const runNext = (): void => {
  if (activeCount >= maxConcurrentLoads) return;
  const task = queue.shift();
  if (!task) return;
  activeCount += 1;
  task.start();
};

/**
 * Resolve `key` to a Blob, using the cache when present, coalescing
 * concurrent callers for the same key into a single `loader()` call, and
 * running the loader through a concurrency-limited FIFO queue otherwise.
 * The resolved Blob is cached (subject to the per-entry size cap) for next
 * time. `loader` is only ever invoked once per outstanding request for a key.
 *
 * `loader` is wrapped so a *synchronous* throw is treated the same as a
 * rejected promise: the caller still gets a rejection, the slot is still
 * released, and the next queued task still runs.
 *
 * See `LoadCachedMediaOptions.priority` for how 'high' loads skip the queue.
 */
export const loadCachedMedia = (
  key: string,
  loader: () => Promise<Blob>,
  options?: LoadCachedMediaOptions
): Promise<Blob> => {
  const cached = getCachedMedia(key);
  if (cached) return Promise.resolve(cached);

  const existing = inFlight.get(key);
  if (existing) return existing;

  const priority = options?.priority ?? 'normal';
  const startGeneration = generation;
  let settleResolve: (blob: Blob) => void = () => undefined;
  let settleReject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<Blob>((resolve, reject) => {
    settleResolve = resolve;
    settleReject = reject;
  });

  // `Promise.resolve().then(loader)` instead of calling `loader()` directly:
  // if `loader` throws synchronously (rather than returning a rejected
  // promise), this still turns it into a rejection that flows through the
  // same .catch()/.finally() below instead of escaping to the caller of
  // `start()` and skipping slot release entirely.
  const runLoader = (onSettled: () => void): void => {
    Promise.resolve()
      .then(loader)
      .then((blob) => {
        if (generation === startGeneration) setCacheEntry(key, blob);
        settleResolve(blob);
      })
      .catch((error) => settleReject(error))
      .finally(onSettled);
  };

  if (priority === 'high' && activeHighPriorityCount < maxHighPriorityLoads) {
    // Bypass the queue entirely: start now, tracked against the separate
    // high-priority cap rather than `activeCount`/`maxConcurrentLoads`.
    activeHighPriorityCount += 1;
    runLoader(() => {
      activeHighPriorityCount -= 1;
    });
  } else {
    const task: QueueTask = {
      start: () =>
        runLoader(() => {
          activeCount -= 1;
          runNext();
        }),
      cancel: (reason) => settleReject(reason),
    };
    // A high-priority load that missed the bypass (both slots busy) still
    // jumps ahead of every normal-priority load already waiting.
    if (priority === 'high') {
      queue.unshift(task);
    } else {
      queue.push(task);
    }
    runNext();
  }

  inFlight.set(key, promise);
  const clearInFlight = () => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  };
  // Never let a rejected loader promise become an unhandled rejection here —
  // callers still observe it through the returned promise.
  promise.then(clearInFlight, clearInFlight);

  return promise;
};

export const getMediaCacheStats = (): { entries: number; bytes: number } => ({
  entries: cache.size,
  bytes: totalBytes,
});

/**
 * Drop every cached Blob and queued/in-flight bookkeeping. Called from the
 * same logout/clear sites as clearMessageCache() — decrypted media must not
 * survive a logout in memory any longer than necessary.
 *
 * Loads already running are left to finish rather than aborted mid-flight;
 * the generation check in loadCachedMedia() just stops their result from
 * being written back into the (now-cleared) cache. Loads still waiting in
 * the queue are cancelled outright — their promise rejects and the loader is
 * never invoked — so nothing is left permanently pending.
 */
export const clearMediaCache = (): void => {
  generation += 1;
  cache.clear();
  totalBytes = 0;
  inFlight.clear();
  const pending = queue.splice(0, queue.length);
  pending.forEach((task) => task.cancel(new Error('Media cache cleared')));
};
