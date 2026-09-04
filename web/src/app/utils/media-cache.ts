// In-memory cache for decrypted/downloaded media Blobs, shared across every
// consumer that displays the same underlying resource (a timeline image, the
// image-viewer main view, and its thumbnail strip). Nothing here ever touches
// disk: entries live only in this module's memory and are gone on reload or
// on clearMediaCache() at logout.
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
// There is deliberately no concurrency limiter here: loadCachedMedia() starts
// its loader immediately. The browser's own per-origin connection scheduling
// already handles parallelism for the underlying fetches; an application-level
// cap on top of that only added latency (every load past the cap sat idle
// behind others) without a demonstrated benefit.

export const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_ENTRY_BYTES = 24 * 1024 * 1024;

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

// Map iteration order is insertion order; re-inserting a touched key (delete
// then set) moves it to the most-recently-used end, so the least-recently
// touched entry is always first when eviction walks from the front.
const cache = new Map<string, CacheEntry>();
let totalBytes = 0;

const inFlight = new Map<string, Promise<Blob>>();

// Bumped on every clearMediaCache() call. A loader started before a clear
// checks its captured generation before writing back into the cache, so a
// slow request that resolves after logout can't resurrect a cache entry.
let generation = 0;

let maxCacheBytes = DEFAULT_MAX_CACHE_BYTES;
let maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES;

// Test-only hook: production code should rely on the defaults above.
export const __setMediaCacheLimitsForTesting = (limits: {
  maxCacheBytes?: number;
  maxEntryBytes?: number;
}): void => {
  if (typeof limits.maxCacheBytes === 'number') maxCacheBytes = limits.maxCacheBytes;
  if (typeof limits.maxEntryBytes === 'number') maxEntryBytes = limits.maxEntryBytes;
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

/**
 * Resolve `key` to a Blob, using the cache when present and coalescing
 * concurrent callers for the same key into a single `loader()` call.
 * Otherwise `loader` is started immediately — there is no queue or
 * concurrency limit here; the browser's own connection scheduling handles
 * parallelism. The resolved Blob is cached (subject to the per-entry size
 * cap) for next time. `loader` is only ever invoked once per outstanding
 * request for a key; a rejected load is dropped from the in-flight map so
 * the next call retries.
 *
 * `loader` is wrapped so a *synchronous* throw is treated the same as a
 * rejected promise: the caller still gets a rejection.
 */
export const loadCachedMedia = (key: string, loader: () => Promise<Blob>): Promise<Blob> => {
  const cached = getCachedMedia(key);
  if (cached) return Promise.resolve(cached);

  const existing = inFlight.get(key);
  if (existing) return existing;

  const startGeneration = generation;

  // `Promise.resolve().then(loader)` instead of calling `loader()` directly:
  // if `loader` throws synchronously (rather than returning a rejected
  // promise), this still turns it into a rejection that flows through the
  // same .then()/.catch() below instead of escaping synchronously.
  const promise = Promise.resolve()
    .then(loader)
    .then((blob) => {
      if (generation === startGeneration) setCacheEntry(key, blob);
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

export const getMediaCacheStats = (): { entries: number; bytes: number } => ({
  entries: cache.size,
  bytes: totalBytes,
});

/**
 * Drop every cached Blob and in-flight bookkeeping. Called from the same
 * logout/clear sites as clearMessageCache() — decrypted media must not
 * survive a logout in memory any longer than necessary.
 *
 * Loads already running are left to finish rather than aborted mid-flight;
 * the generation check in loadCachedMedia() just stops their result from
 * being written back into the (now-cleared) cache.
 */
export const clearMediaCache = (): void => {
  generation += 1;
  cache.clear();
  totalBytes = 0;
  inFlight.clear();
};
