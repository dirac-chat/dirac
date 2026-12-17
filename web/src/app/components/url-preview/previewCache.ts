import { isSignInRetired, onSignInsChanged } from '../../state/signIns';

/*
 * What link previews fetched this session, so that a card shown again
 * renders at once instead of growing from nothing: the homeserver's
 * previews, the parsed fxTwitter answers and the authenticated preview
 * images. Each is kept for the sign-in that fetched it (`AccountSummary`'s
 * `signIn`): another account signed in beside it, or a later sign-in of the
 * same user, asks for its own. What a sign-in fetched goes when it ends, in
 * every tab, and an answer that comes after that is not kept.
 */

/** A homeserver's preview of a link: its Open Graph fields. */
export type UrlPreviewResponse = Record<string, unknown> & { 'og:site_name'?: string };

/** Names a sign-in in the caches' keys; no newline, which ends it in a key. */
export const previewOwner = (account: string, signIn: string | undefined): string =>
  JSON.stringify([account, signIn ?? '']);

const ownerOf = (key: string): [string, string] => {
  try {
    const parsed = JSON.parse(key.slice(0, key.indexOf('\n'))) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string')
      return [parsed[0], parsed[1]];
  } catch {
    // Not a key of these caches.
  }
  return ['', ''];
};

const ownerRetired = (key: string): boolean => isSignInRetired(ownerOf(key)[1] || undefined);

/** Keeps `value` under `key`, newest last, dropping the oldest past `limit`. */
export const keepBounded = <T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  limit: number,
  drop?: (value: T) => void
) => {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    const dropped = cache.get(oldest.value);
    cache.delete(oldest.value);
    if (drop && dropped !== undefined) drop(dropped);
  }
};

/**
 * Keeps an entry of a cache below for its sign-in, unless that sign-in
 * ended meanwhile; whether it was kept.
 */
const keepOwned = <T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  limit: number,
  drop?: (value: T) => void
): boolean => {
  if (ownerRetired(key)) return false;
  keepBounded(cache, key, value, limit, drop);
  return true;
};

// fxTwitter answers, parsed, per sign-in and fetch URL or profile handle.
const TWITTER_CACHE_LIMIT = 200;
export const twitterStatusCache = new Map<string, unknown>();
export const twitterProfileCache = new Map<string, unknown>();
export const twitterKey = (owner: string, of: string) => `${owner}\n${of}`;
export const keepTwitter = (cache: Map<string, unknown>, key: string, value: unknown): void => {
  keepOwned(cache, key, value, TWITTER_CACHE_LIMIT);
};

export type PreviewCommand = (
  method: 'raw.request',
  params: { method: string; path: string; query?: Array<[string, string]> }
) => Promise<unknown>;

const DAY_MS = 24 * 60 * 60 * 1000;
const PREVIEW_CACHE_LIMIT = 200;
const previewCache = new Map<string, Promise<UrlPreviewResponse>>();
/**
 * The answers that came, so that a card shown again renders them in its
 * first render instead of growing from nothing under the user's eyes.
 */
const previewAnswers = new Map<string, UrlPreviewResponse>();

/** Per sign-in (its own homeserver answered), link and day. */
const previewKey = (owner: string, url: string, ts: number) =>
  `${owner}\n${Math.floor(ts / DAY_MS) * DAY_MS}_${url}`;

/** The sign-in's preview of a link, if it already came this session. */
export const cachedUrlPreview = (owner: string, url: string, ts: number) =>
  previewAnswers.get(previewKey(owner, url, ts));

/**
 * Asks the homeserver for its preview of a link. The answer is kept for the
 * session, per sign-in, link and day, so a message shown again does not ask
 * again.
 */
export const loadUrlPreview = (
  command: PreviewCommand,
  owner: string,
  url: string,
  ts: number
): Promise<UrlPreviewResponse> => {
  const day = Math.floor(ts / DAY_MS) * DAY_MS;
  const key = previewKey(owner, url, ts);
  const cached = previewCache.get(key);
  if (cached) return cached;
  const preview = command('raw.request', {
    method: 'GET',
    path: '/_matrix/client/v1/media/preview_url',
    query: [
      ['url', url],
      ['ts', String(day)],
    ],
  }) as Promise<UrlPreviewResponse>;
  if (!keepOwned(previewCache, key, preview, PREVIEW_CACHE_LIMIT)) return preview;
  preview.then(
    (answer) => {
      if (previewCache.get(key) === preview) {
        keepOwned(previewAnswers, key, answer, PREVIEW_CACHE_LIMIT);
      }
    },
    // A failed lookup may work later.
    () => {
      if (previewCache.get(key) === preview) previewCache.delete(key);
    }
  );
  return preview;
};

/**
 * Authenticated preview images, fetched once per session and sign-in (and
 * token, where the page holds one): a card shown again shows its image at
 * once. The bytes are kept, never an object URL: a card makes and holds its
 * own (`useObjectUrl`), so that an image dropped from here stays shown
 * wherever it is shown.
 */
const IMAGE_CACHE_MAX_ENTRIES = 60;
const IMAGE_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const IMAGE_CACHE_MAX_BYTES_DESKTOP = 8 * 1024 * 1024;
const IMAGE_CACHE_MAX_BYTES_ANDROID = 4 * 1024 * 1024;

type ImageCacheLimits = {
  maxEntries: number;
  maxEntryBytes: number;
  maxBytes: number;
};

const defaultImageCacheLimits = (): ImageCacheLimits => ({
  maxEntries: IMAGE_CACHE_MAX_ENTRIES,
  maxEntryBytes: IMAGE_CACHE_MAX_ENTRY_BYTES,
  maxBytes: /Android/i.test(globalThis.navigator?.userAgent ?? '')
    ? IMAGE_CACHE_MAX_BYTES_ANDROID
    : IMAGE_CACHE_MAX_BYTES_DESKTOP,
});

let imageCacheLimitsOverride: Partial<ImageCacheLimits> | undefined;
const currentImageCacheLimits = (): ImageCacheLimits => ({
  ...defaultImageCacheLimits(),
  ...imageCacheLimitsOverride,
});

const imageCache = new Map<string, Blob>();
let imageCacheBytes = 0;
const imageDropped = new Map<string, Set<() => void>>();
export const imageKey = (owner: string, httpUrl: string, token: string | null | undefined) =>
  `${owner}\n${JSON.stringify([token ?? '', httpUrl])}`;
export const cachedPreviewImage = (key: string): Blob | undefined => {
  const cached = imageCache.get(key);
  if (!cached) return undefined;
  // Touch LRU order.
  imageCache.delete(key);
  imageCache.set(key, cached);
  return cached;
};

const evictPreviewImagesIfNeeded = (): void => {
  const { maxEntries, maxBytes } = currentImageCacheLimits();
  while (imageCache.size > maxEntries || imageCacheBytes > maxBytes) {
    const oldest = imageCache.keys().next();
    if (oldest.done) break;
    const dropped = imageCache.get(oldest.value);
    imageCache.delete(oldest.value);
    if (dropped) imageCacheBytes -= dropped.size;
  }
};

/**
 * Keeps the bytes of an image; returns `false` only when the sign-in that
 * fetched them ended (meaning the caller must neither keep nor show them).
 * An oversized image is skipped from the cache while still returning `true`
 * so the caller can display it.
 */
export const keepPreviewImage = (key: string, image: Blob): boolean => {
  if (ownerRetired(key)) return false;
  const { maxEntryBytes } = currentImageCacheLimits();
  const previous = imageCache.get(key);
  if (previous) {
    imageCache.delete(key);
    imageCacheBytes -= previous.size;
  }
  if (image.size > maxEntryBytes) return true;
  imageCache.set(key, image);
  imageCacheBytes += image.size;
  evictPreviewImagesIfNeeded();
  return true;
};

export const getPreviewImageCacheStats = (): { entries: number; bytes: number } => ({
  entries: imageCache.size,
  bytes: imageCacheBytes,
});

export const __setPreviewImageCacheLimitsForTesting = (
  limits?: Partial<ImageCacheLimits>
): void => {
  imageCacheLimitsOverride = limits;
  evictPreviewImagesIfNeeded();
};

/** Hears when the image kept under `key` could not be shown and was dropped. */
export const onPreviewImageDropped = (key: string, listener: () => void): (() => void) => {
  const listeners = imageDropped.get(key) ?? new Set();
  imageDropped.set(key, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) imageDropped.delete(key);
  };
};

/**
 * Drops the kept image `image`, which an element could not show (its bytes
 * are no picture): the cards that show it fetch it again.
 */
export const dropPreviewImage = (image: Blob): void => {
  [...imageCache.entries()]
    .filter(([, kept]) => kept === image)
    .forEach(([key, kept]) => {
      imageCache.delete(key);
      imageCacheBytes -= kept.size;
      imageDropped.get(key)?.forEach((listener) => listener());
    });
};

/**
 * Forgets what the sign-in `signIn` of `account` fetched, and what its
 * account fetched under no sign-in (all of the account's when `signIn` is
 * not given).
 */
export const forgetPreviews = (account: string, signIn?: string): void => {
  const owned = (key: string) => {
    const [of, by] = ownerOf(key);
    return of === account && (signIn === undefined || by === '' || by === signIn);
  };
  const drop = <T>(cache: Map<string, T>, release?: (value: T) => void) =>
    [...cache.keys()].filter(owned).forEach((key) => {
      const value = cache.get(key);
      cache.delete(key);
      if (release && value !== undefined) release(value);
    });
  drop(previewCache);
  drop(previewAnswers);
  drop(twitterStatusCache);
  drop(twitterProfileCache);
  drop(imageCache, (blob) => {
    imageCacheBytes -= blob.size;
  });
};

// What a sign-in that ended fetched goes, in every tab.
onSignInsChanged(({ ended }) =>
  ended.forEach(({ account, signIn }) => forgetPreviews(account, signIn))
);
