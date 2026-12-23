/* eslint-disable no-void */
import { pageKeptByBackend } from '../../backend/pageStorage';
import {
  packVariantOwner,
  clearPackMediaRegistry,
  packMediaGeneration,
} from './media/packMediaRegistry';
// On-disk (IndexedDB) cache for pack-style media only — emoji items, sticker
// items, pack avatar icons, and the same images where they appear as
// reactions, inline message emoji and unencrypted timeline stickers
// (everything that goes through useCachedMediaSrc). Nothing else — never
// message attachments, never an encrypted file — ever reaches this store; see
// the module comment on ../hooks/useCachedMediaSrc for the call sites this
// backs.
//
// Why pack-style media gets a disk tier and other media doesn't: these images
// are small, shared across every room that references them, and were
// re-fetched from scratch on every launch (the in-memory pools in
// ./media-cache are gone on reload). Attachments and timeline media are
// session-scoped by nature and already covered by those in-memory pools.
// Images that no loaded pack references — a reaction from a pack this account
// never opened, say — are kept until sweepPackMedia finds them unused for
// SWEEP_MIN_AGE_MS, so a week of disuse ages them out.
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
// Every exported function degrades to a no-op — resolving undefined/false/void
// rather than throwing — when IndexedDB is unavailable (private browsing,
// disabled storage, a quota error, ...). Callers always have a fallback (the
// network, or a plain <img src>), so a store that can't open must never
// surface as an error to them.

const DB_NAME = 'dirac-pack-media';
const DB_VERSION = 2;
const META = 'metadata';
const TOTAL = 'accounting';
const STORAGE_TIMEOUT = 2000;
const STORE_NAME = 'media';
const LAST_USED_INDEX = 'lastUsed';

export const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
// Media no loaded pack references — a reaction or inline emoji from an unknown
// pack — persists only when small, so one message full of large "emoji" from
// any sender cannot flush the packs this account actually uses out of the LRU.
export const MAX_UNREFERENCED_ENTRY_BYTES = 512 * 1024;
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

// Blob data and accounting commit atomically, including across tabs. Only the
// v1 migration scans Blob-bearing records; ordinary writes inspect metadata.
// `unreferenced` marks media written on behalf of consumers whose image no
// loaded pack referenced (see MAX_UNREFERENCED_ENTRY_BYTES). Eviction spends
// those entries first, so reactions and inline emoji from arbitrary senders can
// only displace each other, never the packs this account uses.
type Metadata = { bytes: number; lastUsed: number; unreferenced?: true };
let dbPromise: Promise<IDBDatabase> | undefined;
let bypassUntil = 0;
const transactions = new Set<IDBTransaction>();
const aborted = new WeakSet<IDBTransaction>();

/** Ends a transaction, unless it has just finished: then it can no longer be aborted. */
const abortTransaction = (tx: IDBTransaction) => {
  aborted.add(tx);
  try {
    tx.abort();
  } catch {
    // A browser may say so before it says that the transaction is complete.
  }
};

/**
 * Takes the answer to a request. WebKit still gives one of a transaction that
 * was aborted, by this page or because a request of it failed, and in which
 * nothing more can be asked.
 */
const answered = <T>(request: IDBRequest<T>, take: (result: T) => void) => {
  request.onsuccess = () => {
    if (!request.transaction || !aborted.has(request.transaction)) take(request.result);
  };
};

const openDb = (): Promise<IDBDatabase> => {
  // In the desktop app the webview's databases are files in the clear: the
  // images stay in memory, and the backend's media store keeps the files.
  if (pageKeptByBackend()) return Promise.reject(new Error('Kept in memory only'));
  if (Date.now() < bypassUntil) return Promise.reject(new Error('Pack storage unavailable'));
  if (dbPromise) return dbPromise;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    let abandoned = false;
    const fail = () => {
      abandoned = true;
      bypassUntil = Date.now() + 30_000;
      reject(new Error('Pack storage unavailable'));
    };
    const timer = setTimeout(fail, STORAGE_TIMEOUT);
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      clearTimeout(timer);
      fail();
      return;
    }
    request.onupgradeneeded = () => {
      if (abandoned) {
        request.transaction?.abort();
        return;
      }
      const db = request.result;
      const tx = request.transaction;
      if (!tx) return;
      const media = db.objectStoreNames.contains(STORE_NAME)
        ? tx.objectStore(STORE_NAME)
        : db.createObjectStore(STORE_NAME);
      if (!media.indexNames.contains(LAST_USED_INDEX))
        media.createIndex(LAST_USED_INDEX, 'lastUsed');
      const meta = db.createObjectStore(META);
      meta.createIndex(LAST_USED_INDEX, 'lastUsed');
      const total = db.createObjectStore(TOTAL);
      let bytes = 0;
      const scan = media.openCursor();
      scan.onsuccess = () => {
        const cursor = scan.result;
        if (cursor) {
          const record = cursor.value as PackMediaRecord;
          meta.put({ bytes: record.bytes, lastUsed: record.lastUsed }, cursor.primaryKey);
          bytes += record.bytes;
          cursor.continue();
        } else total.put(bytes, 'bytes');
      };
    };
    request.onblocked = () => {
      /* The open deadline also covers blocked upgrades. */
    };
    request.onerror = () => {
      clearTimeout(timer);
      fail();
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      if (abandoned) {
        db.close();
        return;
      }
      db.onversionchange = () => {
        db.close();
        dbPromise = undefined;
      };
      db.onclose = () => {
        dbPromise = undefined;
      };
      resolve(db);
    };
  });
  dbPromise = pending;
  pending.catch(() => {
    if (dbPromise === pending) dbPromise = undefined;
  });
  return pending;
};

const transact = async <T>(
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction, result: (value: T) => void) => void,
  generation = packMediaGeneration()
): Promise<T> => {
  const db = await openDb();
  if (generation !== packMediaGeneration()) throw new Error('Pack session ended');
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, META, TOTAL], mode);
    transactions.add(tx);
    let value: T;
    const finish = () => {
      clearTimeout(timer);
      transactions.delete(tx);
    };
    const timer = setTimeout(() => {
      bypassUntil = Date.now() + 30_000;
      abortTransaction(tx);
      // Said here, too: a browser may not say of every transaction that it ended.
      finish();
      reject(new Error('Pack storage does not answer'));
    }, STORAGE_TIMEOUT);
    tx.oncomplete = () => {
      finish();
      resolve(value);
    };
    tx.onabort = () => {
      finish();
      reject(tx.error ?? new Error('Pack transaction aborted'));
    };
    tx.onerror = () => {
      // A request that failed ends the transaction; onabort says so afterwards.
      aborted.add(tx);
    };
    try {
      run(tx, (next) => {
        value = next;
      });
    } catch (error) {
      abortTransaction(tx);
    }
  });
};

type PendingWrite = {
  blob: Blob;
  generation: number;
  unreferenced: boolean;
  done: Array<(stored: boolean) => void>;
};
const pendingWrites = new Map<string, PendingWrite>();
// Count only queued writes. Scanning the queue on every insertion can block
// IndexedDB callbacks long enough for an in-flight transaction to time out.
let pendingBytes = 0;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<void> | undefined;

const writeBatch = (batch: Array<[string, PendingWrite]>) =>
  transact<void>('readwrite', (tx) => {
    const media = tx.objectStore(STORE_NAME);
    const meta = tx.objectStore(META);
    const totals = tx.objectStore(TOTAL);
    const totalRequest = totals.get('bytes');
    answered(totalRequest, (total) => {
      let bytes = Number(total) || 0;
      let remaining = batch.length;
      const evict = () => {
        if (bytes <= MAX_TOTAL_BYTES) {
          totals.put(bytes, 'bytes');
          return;
        }
        // Oldest unreferenced media goes first; referenced pack media is only
        // evicted once no unreferenced entry remains.
        const pass = (unreferencedOnly: boolean) => {
          const scan = meta.index(LAST_USED_INDEX).openCursor();
          answered(scan, (cursor) => {
            if (cursor && bytes > MAX_TOTAL_BYTES) {
              const value = cursor.value as Metadata;
              if (!unreferencedOnly || value.unreferenced) {
                bytes -= value.bytes;
                media.delete(cursor.primaryKey);
                cursor.delete();
              }
              cursor.continue();
            } else if (bytes > MAX_TOTAL_BYTES && unreferencedOnly) pass(false);
            else totals.put(bytes, 'bytes');
          });
        };
        pass(true);
      };
      batch.forEach(([key, entry]) => {
        answered(meta.get(key), (previous) => {
          const stored = previous as Metadata | undefined;
          if (entry.generation === packMediaGeneration()) {
            bytes += entry.blob.size - (stored?.bytes ?? 0);
            const record: Metadata = { bytes: entry.blob.size, lastUsed: Date.now() };
            // An entry already stored as referenced stays referenced: a reaction
            // that renders before its pack registers must not demote pack media.
            if (entry.unreferenced && (!stored || stored.unreferenced)) record.unreferenced = true;
            // The image before anything else is written: WebKit, where it keeps
            // no files (a private window), ends the transaction properly only
            // then. After another change it stops the whole database instead.
            media.put({ ...record, blob: entry.blob }, key);
            meta.put(record, key);
          }
          remaining -= 1;
          if (remaining === 0) evict();
        });
      });
    });
  });

const flush = (): Promise<void> => {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  if (flushing) return flushing.then(() => flush());
  const batch = Array.from(pendingWrites).slice(0, 32);
  if (!batch.length) return Promise.resolve();
  batch.forEach(([key, entry]) => {
    pendingWrites.delete(key);
    pendingBytes -= entry.blob.size;
  });
  flushing = writeBatch(batch)
    .then(
      () => true,
      () => false
    )
    .then((stored) => {
      batch.forEach(([, entry]) =>
        entry.done.forEach((done) => done(stored && entry.generation === packMediaGeneration()))
      );
      flushing = undefined;
    });
  return flushing.then(() => flush());
};

export const getPackMedia = async (key: string): Promise<Blob | undefined> => {
  const generation = packMediaGeneration();
  try {
    const record = await transact<PackMediaRecord | undefined>(
      'readonly',
      (tx, result) => {
        answered(tx.objectStore(STORE_NAME).get(key), (found) => {
          const stored = found as PackMediaRecord | undefined;
          if (!stored) {
            result(undefined);
            return;
          }
          answered(tx.objectStore(META).get(key), (metadata) =>
            result({ ...stored, lastUsed: metadata?.lastUsed ?? stored.lastUsed })
          );
        });
      },
      generation
    );
    if (!record || generation !== packMediaGeneration()) return undefined;
    if (shouldRefreshLastUsed(record.lastUsed, Date.now())) {
      // Re-read metadata in the transaction: a delayed touch must never resurrect
      // an evicted image or overwrite a newer replacement with an older Blob.
      void transact<void>(
        'readwrite',
        (tx) => {
          const meta = tx.objectStore(META);
          answered(meta.get(key), (metadata) => {
            const current = metadata as Metadata | undefined;
            if (current && shouldRefreshLastUsed(current.lastUsed, Date.now()))
              meta.put({ ...current, lastUsed: Date.now() }, key);
          });
        },
        generation
      ).catch(() => undefined);
    }
    return record.blob;
  } catch {
    return undefined;
  }
};

// Return whether the batch committed so best-effort callers can retry a skipped
// or failed write without repeating successful writes on every memory hit.
export const putPackMedia = (key: string, blob: Blob, unreferenced = false): Promise<boolean> => {
  if (!isWithinEntryBudget(blob.size)) return Promise.resolve(false);
  const generation = packMediaGeneration();
  return new Promise<boolean>((resolve) => {
    const previous = pendingWrites.get(key);
    const nextPendingBytes = pendingBytes - (previous?.blob.size ?? 0) + blob.size;
    if (nextPendingBytes > 16 * 1024 * 1024) {
      resolve(false);
      return;
    }
    pendingBytes = nextPendingBytes;
    pendingWrites.set(key, {
      blob,
      generation,
      // A referenced write queued for the same key keeps the entry referenced.
      unreferenced: unreferenced && (previous?.unreferenced ?? true),
      done: [...(previous?.done ?? []), resolve],
    });
    if (!flushTimer)
      flushTimer = setTimeout(() => {
        void flush();
      }, 50);
    if (pendingWrites.size >= 32 && !flushing) void flush();
  });
};

const removeWhere = (select: (key: string, value: Metadata) => boolean, key?: string) =>
  transact<void>('readwrite', (tx) => {
    const media = tx.objectStore(STORE_NAME);
    const meta = tx.objectStore(META);
    const totals = tx.objectStore(TOTAL);
    answered(totals.get('bytes'), (total) => {
      let bytes = Number(total) || 0;
      answered(meta.openCursor(key), (cursor) => {
        if (!cursor) {
          totals.put(bytes, 'bytes');
          return;
        }
        const value = cursor.value as Metadata;
        if (select(String(cursor.primaryKey), value)) {
          bytes -= value.bytes;
          media.delete(cursor.primaryKey);
          cursor.delete();
        }
        cursor.continue();
      });
    });
  });

export const sweepPackMedia = async (
  referencedMxcs: Set<string>,
  now = Date.now(),
  minAgeMs = SWEEP_MIN_AGE_MS
): Promise<void> => {
  if (!referencedMxcs.size) return;
  await flush();
  await removeWhere(
    (key, value) => !referencedMxcs.has(packVariantOwner(key)) && now - value.lastUsed >= minAgeMs
  ).catch(() => undefined);
};

export const removePackMedia = async (key: string): Promise<void> => {
  const pending = pendingWrites.get(key);
  if (pending) {
    pendingWrites.delete(key);
    pendingBytes -= pending.blob.size;
    pending.done.forEach((done) => done(false));
  }
  // Existing transactions precede this transaction in IndexedDB's ordering.
  await removeWhere(() => true, key).catch(() => undefined);
};

export const clearPackMediaStore = async (): Promise<void> => {
  clearPackMediaRegistry();
  pendingWrites.forEach((entry) => entry.done.forEach((done) => done(false)));
  pendingWrites.clear();
  pendingBytes = 0;
  clearTimeout(flushTimer);
  flushTimer = undefined;
  transactions.forEach(abortTransaction);
  await flushing;
  await transact<void>('readwrite', (tx) => {
    tx.objectStore(STORE_NAME).clear();
    tx.objectStore(META).clear();
    tx.objectStore(TOTAL).put(0, 'bytes');
  }).catch(() => undefined);
};
