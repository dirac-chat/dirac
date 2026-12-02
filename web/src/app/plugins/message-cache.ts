const CACHE_KEY = 'dirac_message_cache';
const MAX_CACHE_SIZE = 5000;
// Upper bound on how long a dirty cache may wait for an idle period before it
// is written anyway, so continuous activity (scrolling, a busy room) still
// persists roughly every couple of seconds.
const MAX_FLUSH_DELAY_MS = 2000;
// Used when requestIdleCallback is unavailable.
const FALLBACK_FLUSH_DELAY_MS = 1000;

// Each text is kept under the account that saw it, as `<account>|<event ID>`:
// several accounts can be signed in on one device, and none may read what
// another kept. Neither user IDs nor event IDs contain `|`.
const keyOf = (account: string, eventId: string) => `${account}|${eventId}`;

type CachedMessage = {
  body: string;
  msgtype?: string;
  sender: string;
  ts: number;
};

let cache: Map<string, CachedMessage> | null = null;
let dirty = false;
let idleHandle: number | undefined;
let timerHandle: ReturnType<typeof setTimeout> | undefined;
let listenersInstalled = false;
// Set by clearMessageCache(). Once closed the cache accepts no new entries and
// never writes to storage again; every caller reloads the page right after.
let closed = false;

function hasStorage(): boolean {
  try {
    // Merely touching `localStorage` throws a SecurityError in Chromium when
    // site data is blocked, so the access itself must be guarded.
    return typeof localStorage !== 'undefined' && localStorage !== null;
  } catch {
    return false;
  }
}

/**
 * Accept a persisted entry only if it has the shape readers rely on. Anything
 * else (null, a string, a missing or non-numeric ts, ...) is dropped so that a
 * corrupt store can never make a later flush throw.
 */
function toCachedMessage(value: unknown): CachedMessage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { body, sender, ts, msgtype } = value as Record<string, unknown>;
  if (typeof body !== 'string' || typeof sender !== 'string') return undefined;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return undefined;
  return typeof msgtype === 'string' ? { body, sender, ts, msgtype } : { body, sender, ts };
}

function getCache(): Map<string, CachedMessage> {
  if (cache === null) {
    const loaded = new Map<string, CachedMessage>();
    if (hasStorage()) {
      try {
        const parsed: unknown = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.entries(parsed).forEach(([key, value]) => {
            const entry = toCachedMessage(value);
            // An entry kept before texts were kept per account belongs to
            // nobody it can be shown to, and is dropped.
            if (entry && key.includes('|')) loaded.set(key, entry);
            else dirty = true;
          });
        }
      } catch {
        // Corrupt or unreadable cache: start empty.
      }
    }
    cache = loaded;
  }
  return cache;
}

function evictOldest(c: Map<string, CachedMessage>, count: number) {
  if (count <= 0) return;
  Array.from(c.entries())
    .sort((a, b) => a[1].ts - b[1].ts)
    .slice(0, count)
    .forEach(([key]) => c.delete(key));
}

function serialize(c: Map<string, CachedMessage>): string {
  const obj: Record<string, CachedMessage> = {};
  c.forEach((value, key) => {
    obj[key] = value;
  });
  return JSON.stringify(obj);
}

function cancelScheduledFlush() {
  if (idleHandle !== undefined) {
    if (typeof cancelIdleCallback === 'function') cancelIdleCallback(idleHandle);
    idleHandle = undefined;
  }
  if (timerHandle !== undefined) {
    clearTimeout(timerHandle);
    timerHandle = undefined;
  }
}

/**
 * Write the in-memory cache to localStorage if it has unsaved entries.
 * Never throws: a quota failure evicts the oldest half and retries once, then
 * gives up silently. Readers keep working from memory either way. The size cap
 * is enforced here even when storage is unavailable so memory stays bounded.
 */
export function flushMessageCache() {
  try {
    cancelScheduledFlush();
    if (closed || !dirty) return;
    dirty = false;

    const c = getCache();
    // Over-cap entries stay readable from memory until this eviction runs.
    evictOldest(c, c.size - MAX_CACHE_SIZE);
    if (!hasStorage()) return;

    try {
      localStorage.setItem(CACHE_KEY, serialize(c));
    } catch {
      evictOldest(c, Math.ceil(c.size / 2));
      try {
        localStorage.setItem(CACHE_KEY, serialize(c));
      } catch {
        // Still failing (quota, private mode, disabled storage): give up.
      }
    }
  } catch {
    // This runs from idle callbacks and unload handlers: never let it throw.
  }
}

/**
 * Drop every cached message from memory, cancel any pending write, and close
 * the cache for good.
 *
 * Logout paths call `localStorage.clear()` and then reload; the reload fires
 * `pagehide`, whose flush would otherwise write the plaintext bodies straight
 * back. Call this right after the clear so nothing survives the purge. The
 * cache stays "loaded" (empty) so a later read does not re-hydrate from
 * storage either.
 *
 * `window.location.reload()` unloads asynchronously, so a React commit can
 * still run between the purge and the unload. The closed latch makes any
 * `cacheMessage` call in that window a no-op and keeps every later flush from
 * writing, so nothing can be re-persisted. All callers reload afterward, so
 * nothing needs the cache once it is closed.
 */
export function clearMessageCache() {
  closed = true;
  cancelScheduledFlush();
  cache = new Map();
  dirty = false;
  if (hasStorage()) {
    try {
      localStorage.removeItem(CACHE_KEY);
    } catch {
      // Storage unavailable: nothing persisted to remove.
    }
  }
}

/**
 * Opens the cache again after `clearMessageCache`, for the next account that
 * signs in on this page: signing out of the last account no longer reloads
 * the page. Called when an account's client is shown, by which time nothing
 * of the account that was removed is on screen.
 */
export function openMessageCache() {
  closed = false;
}

/**
 * Drops the texts kept for one account and writes the cache at once: the
 * account was removed from this device, or its session was ended elsewhere
 * (a lost device signed out from another one keeps nothing it showed).
 */
export function forgetAccountMessages(account: string) {
  if (closed) return;
  const c = getCache();
  const prefix = keyOf(account, '');
  Array.from(c.keys())
    .filter((key) => key.startsWith(prefix))
    .forEach((key) => {
      c.delete(key);
      dirty = true;
    });
  flushMessageCache();
}

function onVisibilityChange() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    flushMessageCache();
  }
}

function installListeners() {
  if (listenersInstalled) return;
  listenersInstalled = true;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', flushMessageCache);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
}

function scheduleFlush() {
  if (idleHandle !== undefined || timerHandle !== undefined) return;
  if (typeof requestIdleCallback === 'function') {
    idleHandle = requestIdleCallback(
      () => {
        idleHandle = undefined;
        flushMessageCache();
      },
      { timeout: MAX_FLUSH_DELAY_MS }
    );
  } else {
    timerHandle = setTimeout(() => {
      timerHandle = undefined;
      flushMessageCache();
    }, FALLBACK_FLUSH_DELAY_MS);
  }
}

export function cacheMessage(
  account: string,
  eventId: string,
  body: string,
  sender: string,
  ts: number,
  msgtype?: string
) {
  if (closed) return;
  const c = getCache();
  const key = keyOf(account, eventId);
  if (c.has(key)) return;
  c.set(key, { body, sender, ts, msgtype });
  dirty = true;
  installListeners();
  scheduleFlush();
}

export function getCachedMessage(account: string, eventId: string): CachedMessage | undefined {
  return getCache().get(keyOf(account, eventId));
}
