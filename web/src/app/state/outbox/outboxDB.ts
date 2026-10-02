import { IContent } from 'matrix-js-sdk';

import { IReplyDraft, TUploadCaption, TUploadMetadata } from '../room/roomInputDrafts';

/**
 * The outbox's crash-recovery journal (see docs/sending.md, Journal).
 *
 * Deliberately *not* a mirror of `outboxAtom`: the atom is the source of truth
 * for a live session, and these records only ever answer "what had the user
 * asked us to send when the app went away?". So the write pattern is
 * create → (media→text hand-off) → delete, and nothing else; per-progress
 * updates would be pure noise.
 *
 * Records are keyed by userId (multi-account) and purged on logout (see
 * docs/sending.md, Logout): a media record holds the **plaintext** original of
 * a file bound for an encrypted room — same trust level as the crypto store,
 * and it must not outlive the session.
 */
const DB_NAME = 'dirac-outbox';
const DB_VERSION = 1;
const STORE_NAME = 'records';
const USER_ID_INDEX = 'userId';

/**
 * One staged file, reduced to what a cold restart of the pipeline needs. The
 * blob is the *plaintext original*, never an encrypted variant: encrypted files
 * are built at staging time against a room key state that may since have
 * changed, so they would be stale on restore. Upload state, mxc results and
 * animated-thumbnail results are omitted for the same reason — resume is a
 * restart, not a continuation.
 */
export type PersistedOutboxItem = {
  id: string;
  blob: Blob;
  name: string;
  mimeType: string;
  metadata: TUploadMetadata;
};

export type MediaOutboxRecord = {
  /** `media:<userId>:<entryId>`; see `mediaRecordId`. */
  id: string;
  kind: 'media';
  userId: string;
  entryId: string;
  roomId: string;
  threadId?: string;
  createdAt: number;
  caption?: TUploadCaption;
  replyTo?: IReplyDraft;
  items: PersistedOutboxItem[];
};

/**
 * A message that has been handed to the SDK (or is about to be) and not yet
 * confirmed by the server. `content` is a complete, built event content, so a
 * retry is a plain re-send with the same transaction id.
 */
export type TextOutboxRecord = {
  /** `text:<userId>:<txnId>`; see `textRecordId`. */
  id: string;
  kind: 'text';
  userId: string;
  txnId: string;
  roomId: string;
  threadId?: string;
  /** `m.room.message` unless the record came from the sticker path. */
  eventType?: string;
  content: IContent;
  createdAt: number;
  /**
   * Set when the record is the media pipeline's hand-off (`issueSends`): the id
   * of the `MediaOutboxEntry` whose files these events carry. On restore it is
   * the proof that the media entry's sends were already issued, so the media
   * record must be dropped rather than replayed — these text records are the
   * recovery path, and they already hold the built content with its mxc URLs.
   */
  sourceEntryId?: string;
};

export type OutboxRecord = MediaOutboxRecord | TextOutboxRecord;

export const mediaRecordId = (userId: string, entryId: string): string =>
  `media:${userId}:${entryId}`;

export const textRecordId = (userId: string, txnId: string): string => `text:${userId}:${txnId}`;

let dbPromise: Promise<IDBDatabase> | undefined;

const openOutboxDb = (): Promise<IDBDatabase> => {
  if (dbPromise) return dbPromise;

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
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex(USER_ID_INDEX, 'userId', { unique: false });
      }
    };

    request.onblocked = () => {
      // Another tab still holds an older version open; the upgrade waits for it.
      // eslint-disable-next-line no-console
      console.warn('[Outbox] The outbox database upgrade is blocked by another tab');
    };

    request.onsuccess = () => {
      const db = request.result;
      // Another tab wants to upgrade (or `clearLoginData` wants to delete) this
      // database: an open handle blocks it indefinitely, so close ours at once
      // and drop the cached promise so the next write reopens.
      db.onversionchange = () => {
        db.close();
        dbPromise = undefined;
      };
      // Forced close (storage eviction, or the `close()` above): same reset, so
      // the next write reopens instead of failing forever.
      db.onclose = () => {
        dbPromise = undefined;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = undefined;
      reject(request.error ?? new Error('Failed to open the outbox database'));
    };
  });

  return dbPromise;
};

const runRequest = <T>(
  mode: IDBTransactionMode,
  execute: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> =>
  openOutboxDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, mode);
        const request = execute(transaction.objectStore(STORE_NAME));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () =>
          reject(request.error ?? new Error('Outbox database request failed'));
        // A quota failure can abort at *commit* time, long after the request
        // itself reported success — without these the promise would never
        // settle and the caller's `.catch(journalError)` would never run.
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Outbox database transaction was aborted'));
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Outbox database transaction failed'));
      })
  );

export const putOutboxRecord = (record: OutboxRecord): Promise<void> =>
  runRequest('readwrite', (store) => store.put(record)).then(() => undefined);

export const deleteOutboxRecord = (id: string): Promise<void> =>
  runRequest('readwrite', (store) => store.delete(id));

export const getOutboxRecords = (userId: string): Promise<OutboxRecord[]> =>
  runRequest<OutboxRecord[]>('readonly', (store) =>
    store.index(USER_ID_INDEX).getAll(IDBKeyRange.only(userId))
  );

/** Logout purge — this user's records only (multi-account). */
export const deleteUserOutboxRecords = (userId: string): Promise<void> =>
  openOutboxDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.index(USER_ID_INDEX).openKeyCursor(IDBKeyRange.only(userId));
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) {
            store.delete(cursor.primaryKey);
            cursor.continue();
          }
        };
        transaction.oncomplete = () => resolve();
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Outbox purge was aborted'));
        transaction.onerror = () => reject(transaction.error ?? new Error('Outbox purge failed'));
      })
  );
