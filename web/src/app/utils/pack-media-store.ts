import { packVariantOwner, clearPackMediaRegistry } from './media/packMediaRegistry';
// On-disk (IndexedDB) cache for image-pack media only — emoji items, sticker
// items, and pack avatar icons (everything that goes through
// useCachedMediaSrc). Nothing else — never message attachments, never
// anything from an encrypted room's timeline — ever reaches this store; see
// the module comment on ../hooks/useCachedMediaSrc for the call sites this
// backs.
//
// Why packs specifically get a disk tier and other media doesn't: packs are
// small, shared across every room that references them, and re-fetched from
// scratch on *every* board open today (the in-memory pools in ./media-cache
// are gone on reload). Attachments and timeline media are session-scoped by
// nature and already covered by those in-memory pools.
//
// Keyed by the mxc URI (`mxc://server/id`), never the resolved http URL:
// Matrix media is immutable — once uploaded, an mxc URI's content never
// changes — and a pack image that gets replaced is given a brand new URI, not
// an update to the old one. So a store keyed this way only ever needs garbage
// collection (see sweepPackMedia below), never invalidation: there is no
// "this entry is now stale" case to detect. Keying by the http URL instead
// would also needlessly fragment one piece of content across whatever
// auth-mode-dependent URL happened to resolve it that session; the mxc URI is
// invariant to that.
//
// Every exported function degrades to a no-op — resolving undefined/void
// rather than throwing — when IndexedDB is unavailable (private browsing,
// disabled storage, a quota error, ...). Callers always have a fallback (the
// network, or a plain <img src>), so a store that can't open must never
// surface as an error to them.

const DB_NAME = 'dirac-pack-media';
const DB_VERSION = 1;
const STORE_NAME = 'media';
const LAST_USED_INDEX = 'lastUsed';

export const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
// getPackMedia() touches an entry's `lastUsed` on every read (so eviction
// order reflects recency), but writing on literally every read is wasteful —
// packs are opened repeatedly in a short span. Throttle that write to at most
// once per hour per entry.
export const LAST_USED_WRITE_THROTTLE_MS = 60 * 60 * 1000;
// Defense in depth for sweepPackMedia: an entry touched this recently is kept
// even if nothing currently references it. A pack can briefly drop out of
// every room's/account's referenced set mid-edit (e.g. a state event update
// event ordering, or an in-progress pack edit) and this window keeps a sweep
// racing that edit from deleting something about to be referenced again.
export const SWEEP_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type PackMediaRecord = {
  blob: Blob;
  bytes: number;
  lastUsed: number;
};

// --- Pure decision logic -----------------------------------------------
//
// Pulled out so the budget/eviction/sweep decisions can be unit tested with
// plain fixtures — no IndexedDB, fake or real, involved.

/** A blob over the per-entry cap is never written to disk. */
export const isWithinEntryBudget = (bytes: number, maxEntryBytes = MAX_ENTRY_BYTES): boolean =>
  bytes <= maxEntryBytes;

/**
 * Given the store's other entries oldest-`lastUsed`-first, the current total
 * bytes they account for, and the bytes about to be added, return the keys
 * (in oldest-first order) that must be evicted to bring the total back under
 * `maxTotalBytes`. Returns [] when nothing needs to go.
 */
export const computeEvictions = (
  oldestFirst: Array<{ key: string; bytes: number }>,
  currentTotalBytes: number,
  incomingBytes: number,
  maxTotalBytes = MAX_TOTAL_BYTES
): string[] => {
  let total = currentTotalBytes + incomingBytes;
  const evictions: string[] = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const entry of oldestFirst) {
    if (total <= maxTotalBytes) break;
    evictions.push(entry.key);
    total -= entry.bytes;
  }
  return evictions;
};

/**
 * Every stored entry not present in `referencedMxcs`, and last used at least
 * `minAgeMs` ago, is deleted. An *empty* reference set never deletes
 * anything — a transient render with no packs yet resolved must not be
 * mistaken for "no packs are referenced anymore" and wipe the whole store.
 * The age floor is defense in depth: an unreferenced entry younger than
 * `minAgeMs` survives regardless (see SWEEP_MIN_AGE_MS).
 */
export const computeSweepDeletions = (
  entries: Array<{ key: string; lastUsed: number }>,
  referencedMxcs: Set<string>,
  now: number,
  minAgeMs: number = SWEEP_MIN_AGE_MS
): string[] =>
  referencedMxcs.size === 0
    ? []
    : entries
        .filter(
          (entry) =>
            !referencedMxcs.has(packVariantOwner(entry.key)) && now - entry.lastUsed >= minAgeMs
        )
        .map((entry) => entry.key);

/** Whether a read should pay for a `lastUsed` write given the throttle window. */
export const shouldRefreshLastUsed = (
  previousLastUsed: number,
  now: number,
  throttleMs = LAST_USED_WRITE_THROTTLE_MS
): boolean => now - previousLastUsed >= throttleMs;

// --- IndexedDB glue -------------------------------------------------------

let dbPromise: Promise<IDBDatabase> | undefined;

const openDb = (): Promise<IDBDatabase> => {
  if (dbPromise) return dbPromise;

  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is not available'));
  }

  dbPromise = new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        // Out-of-line keys: the mxc URI is passed explicitly to
        // get/put/delete rather than living inside the stored value.
        const store = db.createObjectStore(STORE_NAME);
        store.createIndex(LAST_USED_INDEX, 'lastUsed', { unique: false });
      }
    };

    request.onblocked = () => {
      // Another tab still holds an older version open; the upgrade waits.
    };

    request.onsuccess = () => {
      const db = request.result;
      // Another tab wants to upgrade (or clearLoginData wants to delete)
      // this database: an open handle blocks it indefinitely, so close ours
      // and drop the cached promise so the next call reopens.
      db.onversionchange = () => {
        db.close();
        dbPromise = undefined;
      };
      // Forced close (storage eviction, or the close() above): same reset.
      db.onclose = () => {
        dbPromise = undefined;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = undefined;
      reject(request.error ?? new Error('Failed to open the pack media database'));
    };
  });

  return dbPromise;
};

const runRequest = <T>(
  mode: IDBTransactionMode,
  execute: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> =>
  openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, mode);
        const request = execute(tx.objectStore(STORE_NAME));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () =>
          reject(request.error ?? new Error('pack media store request failed'));
        // A quota failure can abort at *commit* time, after the request
        // itself already reported success — without these the promise would
        // never settle.
        tx.onabort = () => reject(tx.error ?? new Error('pack media store transaction aborted'));
        tx.onerror = () => reject(tx.error ?? new Error('pack media store transaction failed'));
      })
  );

const deleteKeys = (keys: string[]): Promise<void> => {
  if (keys.length === 0) return Promise.resolve();
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        keys.forEach((key) => store.delete(key));
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('pack media delete aborted'));
        tx.onerror = () => reject(tx.error ?? new Error('pack media delete failed'));
      })
  );
};

/** All entries, oldest `lastUsed` first — the order eviction walks in. */
const listAllOldestFirst = (
  db: IDBDatabase
): Promise<Array<{ key: string; bytes: number; lastUsed: number }>> =>
  new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const index = store.index(LAST_USED_INDEX);
    const results: Array<{ key: string; bytes: number; lastUsed: number }> = [];
    const request = index.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        const record = cursor.value as PackMediaRecord;
        results.push({
          key: String(cursor.primaryKey),
          bytes: record.bytes,
          lastUsed: record.lastUsed,
        });
        cursor.continue();
      }
    };
    request.onerror = () => reject(request.error ?? new Error('pack media list failed'));
    tx.oncomplete = () => resolve(results);
    tx.onabort = () => reject(tx.error ?? new Error('pack media list aborted'));
  });

// --- Mutex ----------------------------------------------------------------
//
// Every *mutating* operation (put, sweep, clear, and the throttled lastUsed
// refresh) is serialized through this in-module promise chain. Without it,
// concurrent putPackMedia calls — the emoji board fires one per item as
// packs resolve — each read the store, decide independently what to evict,
// and write back, which both corrupts any cached running total and can
// evict an entry a concurrent call just wrote (it reads stale "current
// total" before the other call's write lands). Serializing means each
// operation sees a store state that reflects every operation before it, so
// the total is computed fresh from the store within the critical section
// (see the `all` scans in putPackMedia/sweepPackMedia below) rather than
// trusted from a counter that could drift out of sync with reality.
//
// Reads (getPackMedia's `get`) are deliberately NOT serialized — only its
// best-effort lastUsed write goes through the mutex.
let mutexTail: Promise<unknown> = Promise.resolve();

const withMutex = <T>(fn: () => Promise<T>): Promise<T> => {
  // `mutexTail` is always kept settled-resolved (see below), so `fn` only
  // ever runs as the fulfillment handler — chaining after the previous
  // operation, whatever its outcome.
  const run = mutexTail.then(fn);
  // The tail itself must never reject — a rejected tail would permanently
  // wedge every later operation behind it. Each caller still observes its
  // own outcome via the returned `run` promise.
  mutexTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
};

// --- Public API -------------------------------------------------------

/**
 * Read a cached pack image, if present. Refreshes the entry's `lastUsed`
 * (throttled — see LAST_USED_WRITE_THROTTLE_MS) so it survives future
 * eviction longer than an entry nobody has asked for. Resolves undefined on
 * a miss *or* on any failure (including IndexedDB being unavailable) —
 * callers always fall back to network.
 */
export const getPackMedia = async (mxc: string): Promise<Blob | undefined> => {
  try {
    const record = await runRequest<PackMediaRecord | undefined>('readonly', (store) =>
      store.get(mxc)
    );
    if (!record) return undefined;
    const now = Date.now();
    if (shouldRefreshLastUsed(record.lastUsed, now)) {
      // Best-effort: a failed touch must not fail the read that triggered it.
      // Goes through the mutex — it's the one mutating side-effect of an
      // otherwise-unserialized read — so it can't race a concurrent
      // putPackMedia/sweepPackMedia touching the same key.
      withMutex(() =>
        runRequest('readwrite', (store) => store.put({ ...record, lastUsed: now }, mxc))
      ).catch(() => undefined);
    }
    return record.blob;
  } catch {
    return undefined;
  }
};

/**
 * Write-through a freshly downloaded pack image. Skipped entirely for a blob
 * over MAX_ENTRY_BYTES. Otherwise enforces the MAX_TOTAL_BYTES budget first,
 * evicting the least-recently-used entries (by `lastUsed`) until the new
 * entry fits. Never throws — a failed write just means the next read misses
 * and re-downloads, same as today.
 */
export const putPackMedia = async (mxc: string, blob: Blob): Promise<void> => {
  if (!isWithinEntryBudget(blob.size)) return;
  try {
    await withMutex(async () => {
      const db = await openDb();
      // The running total is computed fresh from this scan every time,
      // rather than trusted from a cached counter: with every mutation now
      // serialized through the mutex, this scan always reflects the state
      // left by the operation immediately before it, so there is nothing
      // left to drift.
      const all = await listAllOldestFirst(db);
      const others = all.filter((entry) => entry.key !== mxc);
      const currentTotalExcludingThis = others.reduce((sum, entry) => sum + entry.bytes, 0);

      const evictKeys = computeEvictions(others, currentTotalExcludingThis, blob.size);
      if (evictKeys.length > 0) await deleteKeys(evictKeys);

      await runRequest('readwrite', (store) =>
        store.put({ blob, bytes: blob.size, lastUsed: Date.now() }, mxc)
      );
    });
  } catch {
    // Degrade silently — see module header.
  }
};

/**
 * Delete every stored entry whose mxc URI is not in `referencedMxcs` — the
 * set of every pack avatar and pack image the caller could currently render
 * — and whose `lastUsed` is at least SWEEP_MIN_AGE_MS old. This is how the
 * store stays garbage-collected instead of growing forever (entries are
 * never proactively invalidated; see the module header). A no-op when
 * `referencedMxcs` is empty, so a transient render with no packs resolved
 * yet can never wipe the store; the age floor is further defense in depth
 * against a reference set that is momentarily incomplete.
 */
export const sweepPackMedia = async (
  referencedMxcs: Set<string>,
  now: number = Date.now(),
  minAgeMs: number = SWEEP_MIN_AGE_MS
): Promise<void> => {
  if (referencedMxcs.size === 0) return;
  try {
    await withMutex(async () => {
      const db = await openDb();
      const all = await listAllOldestFirst(db);
      const toDelete = computeSweepDeletions(all, referencedMxcs, now, minAgeMs);
      if (toDelete.length === 0) return;
      await deleteKeys(toDelete);
    });
  } catch {
    // Degrade silently — see module header.
  }
};

/** Remove a cached representation that the browser could not decode. */
export const removePackMedia = async (key: string): Promise<void> => {
  try {
    await withMutex(() => deleteKeys([key]));
  } catch {
    // A failed cache eviction must not prevent the next display fallback.
  }
};

/** Delete every entry. Called from the same logout/clear sites as clearMediaCache(). */
export const clearPackMediaStore = async (): Promise<void> => {
  clearPackMediaRegistry();
  try {
    await withMutex(() => runRequest('readwrite', (store) => store.clear()));
  } catch {
    // Degrade silently — see module header.
  }
};
