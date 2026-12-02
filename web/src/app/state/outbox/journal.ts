/* eslint-disable no-console */
import type { TUploadCaption, TUploadMetadata, IReplyDraft } from '../room/roomInputDrafts';
import type { OutboxText } from './outbox';

/**
 * Where a submission waits, on this device, until the backend's send queue has
 * every event of it: the files as the user picked them and the text, with the
 * transaction ID each event goes out under. Written when the user presses send,
 * before the composer is cleared; trimmed as each event is handed over; deleted
 * once the last one is. At the next start the outbox prepares and hands over
 * what is left, under the same IDs, so an event the backend already had is not
 * queued twice.
 *
 * A record holds the plaintext of files bound for encrypted rooms, as the
 * SDK's stores do for queued uploads: it belongs to the session that wrote it
 * (`deviceId`), and is deleted with the account and ignored by any other
 * session.
 */
const DB_NAME = 'dirac-submissions';
const DB_VERSION = 1;
const STORE_NAME = 'submissions';
const ACCOUNT_INDEX = 'account';

/**
 * Above this many bytes of files a submission is not written down: it is sent
 * from memory, and the page asks before it is closed while that is under way.
 */
export const MAX_JOURNAL_BYTES = 256 * 1024 * 1024;

/**
 * A submission older than this is not sent any more, and its record, with the
 * plaintext of its files, is deleted: the backend's send queue gives up on
 * what it could not send after as long.
 */
export const MAX_JOURNAL_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type JournalFile = {
  id: string;
  /** Dropped once the file is handed over. */
  blob?: Blob;
  name: string;
  type: string;
  metadata: TUploadMetadata;
};

export type JournalRecord = {
  /** `<account> <entryId>`. */
  key: string;
  account: string;
  /** The session that wrote it. */
  deviceId: string;
  /** The tab that works on it; another takes it up once that one is gone. */
  tabId: string;
  entryId: string;
  kind: 'media' | 'text';
  roomId: string;
  threadId?: string;
  createdAt: number;
  /** The transaction ID of each event, in send order. */
  txnIds: string[];
  /** How many events the backend has. */
  issued: number;
  caption?: TUploadCaption;
  replyTo?: IReplyDraft;
  files: JournalFile[];
  /** A text message waiting behind an earlier submission. */
  text?: OutboxText;
};

const recordKey = (account: string, entryId: string) => `${account} ${entryId}`;

let dbPromise: Promise<IDBDatabase> | undefined;

const openDb = (): Promise<IDBDatabase> => {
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
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        store.createIndex(ACCOUNT_INDEX, 'account', { unique: false });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another tab upgrades or deletes the database: let it.
      db.onversionchange = () => {
        db.close();
        dbPromise = undefined;
      };
      db.onclose = () => {
        dbPromise = undefined;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = undefined;
      reject(request.error ?? new Error('could not open the submissions database'));
    };
  });
  return dbPromise;
};

/** Runs `execute` in one transaction, and settles when that is committed. */
const transact = <T>(
  mode: IDBTransactionMode,
  execute: (store: IDBObjectStore) => IDBRequest<T> | void
): Promise<T | undefined> =>
  openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, mode);
        const request = execute(transaction.objectStore(STORE_NAME));
        // A quota failure aborts at commit, after the request succeeded.
        transaction.oncomplete = () => resolve(request ? request.result : undefined);
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('the submissions transaction was aborted'));
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('the submissions transaction failed'));
      })
  );

/**
 * This tab, for as long as it is open. Each tab holds a lock under its ID, so
 * another tab can tell whether the tab that wrote a record is still there.
 */
export const TAB_ID = window.crypto.randomUUID();
const tabLockName = (tabId: string) => `dirac-outbox-tab ${tabId}`;
/** Held while a tab takes up or lets go of an account's records. */
const takeLockName = (account: string) => `dirac-outbox-take ${account}`;
const locks = (): LockManager | undefined =>
  typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : undefined;

/**
 * When this tab last deleted each account's records: a submission made
 * before that (one still being written down as the account was removed) is
 * not written again.
 */
const purgedAt = new Map<string, number>();

/** Writes a submission down when the user sends it. */
export const putJournalRecord = (record: JournalRecord): Promise<void> => {
  const purged = purgedAt.get(record.account);
  if (purged !== undefined && record.createdAt <= purged) return Promise.resolve();
  return transact('readwrite', (store) => store.put(record)).then(() => undefined);
};

export const newJournalRecord = (
  account: string,
  deviceId: string,
  entryId: string,
  rest: Omit<JournalRecord, 'key' | 'account' | 'deviceId' | 'tabId' | 'entryId'>
): JournalRecord => ({
  key: recordKey(account, entryId),
  account,
  deviceId,
  tabId: TAB_ID,
  entryId,
  ...rest,
});

/** The bytes of files a record would hold. */
export const journalBytes = (files: { size: number }[]): number =>
  files.reduce((sum, file) => sum + file.size, 0);

/** Records that `issued` events are handed over, and lets go of their files. */
export const markJournalIssued = async (
  account: string,
  entryId: string,
  issued: number
): Promise<void> => {
  const key = recordKey(account, entryId);
  await transact('readwrite', (store) => {
    const request = store.get(key);
    request.onsuccess = () => {
      const record = request.result as JournalRecord | undefined;
      if (!record) return;
      store.put({
        ...record,
        issued,
        files: record.files.map((file, index) =>
          index < issued ? { ...file, blob: undefined } : file
        ),
      });
    };
  });
};

export const deleteJournalRecord = (account: string, entryId: string): Promise<void> =>
  transact('readwrite', (store) => store.delete(recordKey(account, entryId))).then(() => undefined);

let holdingTabLock = false;
const holdTabLock = () => {
  const manager = locks();
  if (!manager || holdingTabLock) return;
  holdingTabLock = true;
  // Never released: the browser lets go of it when the tab goes.
  manager
    .request(
      tabLockName(TAB_ID),
      () =>
        new Promise<void>(() => {
          // Held for good.
        })
    )
    .catch(() => {
      holdingTabLock = false;
    });
};

/** The tabs of this origin that are open, as far as the browser tells. */
const openTabs = async (manager: LockManager): Promise<Set<string>> => {
  const state = await manager.query();
  const prefix = tabLockName('');
  return new Set(
    (state.held ?? [])
      .map((lock) => lock.name ?? '')
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length))
  );
};

/**
 * The account's records written by this session that no open tab works on,
 * oldest first, now this tab's, with those this tab already had. Those of an
 * earlier session are deleted: what it queued is not sent by a later one. So
 * is every record older than `MAX_JOURNAL_AGE_MS`, of any account.
 *
 * The records are read and taken in one transaction, and only a record whose
 * tab changes is written: nothing written meanwhile (a cancel, an event
 * handed over, a logout) is undone by an older copy.
 */
export const takeJournalRecords = async (
  account: string,
  deviceId: string
): Promise<JournalRecord[]> => {
  holdTabLock();
  const manager = locks();
  const take = async (): Promise<JournalRecord[]> => {
    // Asked before the transaction, which would end while waiting. Without
    // locks (an older webview) there is no telling tabs apart: the apps have
    // one window, and a browser this old is rare.
    const open = manager ? await openTabs(manager) : new Set<string>();
    const oldest = Date.now() - MAX_JOURNAL_AGE_MS;
    const taken: JournalRecord[] = [];
    await transact('readwrite', (store) => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as JournalRecord;
        if (record.createdAt < oldest) {
          cursor.delete();
        } else if (record.account !== account) {
          // Another account's, left as it is.
        } else if (record.deviceId !== deviceId) {
          cursor.delete();
        } else if (record.tabId === TAB_ID) {
          taken.push(record);
        } else if (!open.has(record.tabId)) {
          const mine = { ...record, tabId: TAB_ID };
          cursor.update(mine);
          taken.push(mine);
        }
        cursor.continue();
      };
    });
    return taken.sort((a, b) => a.createdAt - b.createdAt);
  };
  // One tab at a time looks, so two tabs never take the same record.
  if (!manager) return take();
  return manager.request(takeLockName(account), take);
};

/**
 * Lets go of the account's records this tab works on, as it no longer shows
 * the account, so that a tab that does takes them up. Nothing is let go when
 * `keep` answers true by then: the tab shows the account again.
 */
export const releaseJournalRecords = async (
  account: string,
  keep: () => boolean
): Promise<void> => {
  const manager = locks();
  const release = async () => {
    if (keep()) return;
    await transact('readwrite', (store) => {
      const request = store.index(ACCOUNT_INDEX).openCursor(IDBKeyRange.only(account));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as JournalRecord;
        // No tab has this ID.
        if (record.tabId === TAB_ID) cursor.update({ ...record, tabId: '' });
        cursor.continue();
      };
    });
  };
  if (!manager) return release();
  return manager.request(takeLockName(account), release);
};

/** Deletes every record of the account. */
export const purgeJournal = async (account: string): Promise<void> => {
  purgedAt.set(account, Date.now());
  await transact('readwrite', (store) => {
    const request = store.index(ACCOUNT_INDEX).openKeyCursor(IDBKeyRange.only(account));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
  });
};

/** The journal is a safety net: failing to write it never stops a send. */
export const journalError = (error: unknown) => {
  console.warn('[Outbox] Could not write the submission down:', error);
};
