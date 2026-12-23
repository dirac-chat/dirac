const CACHE_KEY = 'dirac_message_cache';
// The accounts each tab must not write texts for, shared by every tab of the
// page: `{ [account]: { removals, removing } }`. `removing` is set while an
// account is being removed and after, until it is signed in again; `removals`
// counts its removals, so that a text a tab kept before one is never written
// after it, even once the account is back.
const REMOVALS_KEY = 'dirac_message_cache_removals';
const MAX_CACHE_SIZE = 5000;
// Upper bound on how long a dirty cache may wait for an idle period before it
// is written anyway, so continuous activity (scrolling, a busy room) still
// persists roughly every couple of seconds.
const MAX_FLUSH_DELAY_MS = 2000;
// Used when requestIdleCallback is unavailable.
const FALLBACK_FLUSH_DELAY_MS = 1000;
// The cache is stored as one text, about a megabyte of it once full, and the
// apps copy every write to a store of their own. A text of at least this many
// characters is therefore written at most once in `LARGE_PAUSE_MS`, not for
// every message; hiding or leaving the page writes what waits at once.
const LARGE_STORE = 100_000;
const LARGE_PAUSE_MS = 10_000;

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

type Removal = { removals: number; removing: boolean };
type Removals = Record<string, Removal>;

let cache: Map<string, CachedMessage> | null = null;
// The text of the store as this tab last read or wrote it: while the storage
// still holds it, `cache` is what it says, with this tab's changes.
let known: string | undefined;
let writtenAt = 0;
let dirty = false;
let idleHandle: number | undefined;
let timerHandle: ReturnType<typeof setTimeout> | undefined;
let listenersInstalled = false;
// What this tab changed since it last wrote: the texts it kept, and the
// accounts it forgot. A write merges them into what is stored then, so that
// one tab never writes back what another tab dropped (an account removed
// there), nor drops what another kept.
const added = new Set<string>();
const forgotten = new Set<string>();
// Entries this tab dropped to stay within the limits, until a write took.
const evicted = new Set<string>();
// For each text this tab kept and has not written, how many removals its
// account had then.
const addedAt = new Map<string, number>();
// The removals as this tab last read or wrote them, to write back after a
// logout cleared the storage.
let removalsSeen: Removals = {};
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

/** The store's text now; undefined when there is none, or it cannot be read. */
function storedText(): string | undefined {
  if (!hasStorage()) return undefined;
  try {
    return localStorage.getItem(CACHE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/** What the store's text says, and whether it held entries that were dropped. */
function readStored(text: string | undefined): {
  stored: Map<string, CachedMessage>;
  dropped: boolean;
} {
  const stored = new Map<string, CachedMessage>();
  let dropped = false;
  known = text;
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.entries(parsed).forEach(([key, value]) => {
          const entry = toCachedMessage(value);
          // An entry kept before texts were kept per account belongs to
          // nobody it can be shown to, and is dropped.
          if (entry && key.includes('|')) stored.set(key, entry);
          else dropped = true;
        });
      }
    } catch {
      // Corrupt or unreadable cache: start empty.
    }
  }
  return { stored, dropped };
}

/**
 * The removals as stored now. Read at the moment of every write, never from
 * an update this tab may not have processed yet.
 */
function readRemovals(): Removals {
  const removals: Removals = {};
  if (!hasStorage()) return removals;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(REMOVALS_KEY) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      Object.entries(parsed).forEach(([account, value]) => {
        const { removals: count, removing } = (value ?? {}) as Record<string, unknown>;
        if (typeof count === 'number' && Number.isFinite(count)) {
          removals[account] = { removals: count, removing: removing === true };
        }
      });
    }
  } catch {
    // Unreadable: nothing is known removed.
  }
  removalsSeen = removals;
  return removals;
}

function writeRemovals(removals: Removals) {
  removalsSeen = removals;
  if (!hasStorage()) return;
  try {
    localStorage.setItem(REMOVALS_KEY, JSON.stringify(removals));
  } catch {
    // Storage full or unavailable: the texts written meanwhile are dropped
    // by `forgetAccountMessages` as before.
  }
}

const accountOf = (key: string) => key.slice(0, key.indexOf('|'));

function getCache(): Map<string, CachedMessage> {
  if (cache === null) {
    const { stored, dropped } = readStored(storedText());
    if (dropped) dirty = true;
    cache = stored;
  }
  return cache;
}

function evictOldest(c: Map<string, CachedMessage>, count: number) {
  if (count <= 0) return;
  Array.from(c.entries())
    .sort((a, b) => a[1].ts - b[1].ts)
    .slice(0, count)
    .forEach(([key]) => {
      c.delete(key);
      evicted.add(key);
    });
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

    let c = getCache();
    const adding = new Set(added);
    const forgetting = new Set(forgotten);
    added.clear();
    forgotten.clear();
    // A text of an account that is being or was removed since this tab kept
    // it is not written, whatever this tab has heard of the removal.
    const removals = readRemovals();
    adding.forEach((key) => {
      const removal = removals[accountOf(key)];
      if (removal && (removal.removing || removal.removals !== (addedAt.get(key) ?? 0))) {
        adding.delete(key);
        c.delete(key);
      }
      addedAt.delete(key);
    });
    Object.entries(removals).forEach(([account, removal]) => {
      if (removal.removing) forgetting.add(keyOf(account, ''));
    });
    if (hasStorage()) {
      // What other tabs wrote meanwhile stays, with this tab's changes on
      // top; this tab then reads what is stored. When none did, that is what
      // it has already.
      const text = storedText();
      const stored = text !== undefined && text === known ? c : readStored(text).stored;
      forgetting.forEach((prefix) => {
        Array.from(stored.keys())
          .filter((key) => key.startsWith(prefix))
          .forEach((key) => stored.delete(key));
      });
      evicted.forEach((key) => stored.delete(key));
      adding.forEach((key) => {
        const entry = c.get(key);
        if (entry) stored.set(key, entry);
      });
      cache = stored;
      c = stored;
    }
    // Over-cap entries stay readable from memory until this eviction runs.
    evictOldest(c, c.size - MAX_CACHE_SIZE);
    if (!hasStorage()) {
      evicted.clear();
      return;
    }

    const write = () => {
      const text = serialize(c);
      localStorage.setItem(CACHE_KEY, text);
      known = text;
      writtenAt = Date.now();
      evicted.clear();
    };
    try {
      write();
    } catch {
      evictOldest(c, Math.ceil(c.size / 2));
      try {
        write();
      } catch {
        // Still failing (quota, private mode, disabled storage): give up
        // for now. This tab's changes wait for its next write.
        adding.forEach((key) => {
          if (c.has(key)) {
            added.add(key);
            addedAt.set(key, removals[accountOf(key)]?.removals ?? 0);
          }
        });
        forgetting.forEach((prefix) => forgotten.add(prefix));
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
  known = undefined;
  dirty = false;
  added.clear();
  addedAt.clear();
  if (hasStorage()) {
    try {
      localStorage.removeItem(CACHE_KEY);
    } catch {
      // Storage unavailable: nothing persisted to remove.
    }
    // A logout clears the whole storage; other tabs still need to know which
    // accounts went.
    if (Object.keys(removalsSeen).length > 0) writeRemovals(removalsSeen);
  }
}

/**
 * Opens the cache again after `clearMessageCache`, for the next account that
 * signs in on this page: signing out of the last account no longer reloads
 * the page. Called when an account's client is shown. It never takes back an
 * account's removal: a tab can show the account once more while another
 * removes it, and nothing it shows then may be kept.
 */
export function openMessageCache() {
  closed = false;
}

/**
 * An account was signed in with a new session, by a login or registration
 * on this page: its texts are kept again from then on, in every tab. What a
 * tab kept before its removal still never is.
 */
export function accountSignedIn(account: string) {
  const removals = readRemovals();
  const removal = removals[account];
  if (removal?.removing) writeRemovals({ ...removals, [account]: { ...removal, removing: false } });
}

/**
 * Marks an account as being removed, before its removal starts: from then on
 * no tab writes a text for it, nor one it kept before, until the account is
 * signed in again (`accountSignedIn`).
 */
export function markAccountRemoving(account: string) {
  const removals = readRemovals();
  const removal = removals[account];
  writeRemovals({
    ...removals,
    [account]: { removals: (removal?.removals ?? 0) + 1, removing: true },
  });
}

/** Takes back `markAccountRemoving` for a removal that failed. */
export function unmarkAccountRemoving(account: string) {
  const removals = readRemovals();
  const removal = removals[account];
  if (removal?.removing) writeRemovals({ ...removals, [account]: { ...removal, removing: false } });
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
    .forEach((key) => c.delete(key));
  Array.from(added)
    .filter((key) => key.startsWith(prefix))
    .forEach((key) => {
      added.delete(key);
      addedAt.delete(key);
    });
  // Also what another tab kept for it, which this tab may not have read.
  forgotten.add(prefix);
  dirty = true;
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

/** How long the next write still waits after the last one. */
function pauseLeft(): number {
  if (known === undefined || known.length < LARGE_STORE) return 0;
  // A clock that was set back must not make it wait longer than one pause.
  return Math.min(LARGE_PAUSE_MS, writtenAt + LARGE_PAUSE_MS - Date.now());
}

function flushWhenIdle() {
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

function scheduleFlush() {
  if (idleHandle !== undefined || timerHandle !== undefined) return;
  const pause = pauseLeft();
  if (pause > 0) {
    timerHandle = setTimeout(() => {
      timerHandle = undefined;
      flushWhenIdle();
    }, pause);
    return;
  }
  flushWhenIdle();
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
  const removal = readRemovals()[account];
  if (removal?.removing) return;
  c.set(key, { body, sender, ts, msgtype });
  added.add(key);
  addedAt.set(key, removal?.removals ?? 0);
  dirty = true;
  installListeners();
  scheduleFlush();
}

export function getCachedMessage(account: string, eventId: string): CachedMessage | undefined {
  return getCache().get(keyOf(account, eventId));
}
