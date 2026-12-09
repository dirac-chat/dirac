/* eslint-disable no-console */
import type { TUploadCaption, TUploadMetadata, IReplyDraft } from '../room/roomInputDrafts';
import { onSignInRecovered, onSignInsChanged, type SignInRecovery } from '../signIns';
import type { MediaOutboxEntry, OutboxText } from './outbox';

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
 *
 * The files are kept apart from the records, each written once and never
 * again, and deleted with their record: WebKit cannot read a stored file
 * again, until the browser restarts, once the value holding it was
 * rewritten. Everything that changes (the tab, the events handed over) is in
 * the record, which holds no file.
 */
const DB_NAME = 'dirac-submissions';
/** The first version kept the files in the records; its data is dropped. */
const DB_VERSION = 3;
const RECORDS = 'submissions';
/** Each file under `[account, entryId, index]`. */
const FILES = 'files';
/** Sign-ins that ended, by their ID: nothing of theirs is written again. */
const RETIRED = 'retired';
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
  /**
   * The file, until it is handed over. Not stored in the record: it is in a
   * store of its own.
   */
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
  /** Held after a device replacement until explicitly retried. */
  recovered?: boolean;
  /** The sign-in it was written for (`AccountSummary.signIn`). */
  signIn?: string;
  /** The tab that works on it; another takes it up once that one is gone. */
  tabId: string;
  entryId: string;
  kind: 'media' | 'text';
  roomId: string;
  threadId?: string;
  showHidden?: boolean;
  draftThreadId?: string | null;
  createdAt: number;
  /** The transaction ID of each event, in send order. */
  txnIds: string[];
  /** How many events the backend has. */
  issued: number;
  caption?: TUploadCaption;
  draftFragment?: MediaOutboxEntry['draftFragment'];
  replyTo?: IReplyDraft;
  files: JournalFile[];
  /** A text message waiting behind an earlier submission. */
  text?: OutboxText;
};

/** A record as stored: without its files' contents. */
type StoredRecord = Omit<JournalRecord, 'files'> & { files: Omit<JournalFile, 'blob'>[] };

const recordKey = (account: string, entryId: string) => `${account} ${entryId}`;
const fileKey = (account: string, entryId: string, index: number) => [account, entryId, index];
/** Every file of a record: an array sorts after any number. */
const recordFiles = (account: string, entryId: string) =>
  IDBKeyRange.bound([account, entryId], [account, entryId, []]);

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
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (event.oldVersion < 2) {
        // Never in a release: what the first version kept is not sent.
        Array.from(db.objectStoreNames).forEach((name) => db.deleteObjectStore(name));
        const records = db.createObjectStore(RECORDS, { keyPath: 'key' });
        records.createIndex(ACCOUNT_INDEX, 'account', { unique: false });
        db.createObjectStore(FILES);
      }
      if (event.oldVersion < 3) db.createObjectStore(RETIRED);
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

/** Runs `execute` in one transaction over every store, and settles when that is committed. */
const transact = (
  mode: IDBTransactionMode,
  execute: (records: IDBObjectStore, files: IDBObjectStore, retired: IDBObjectStore) => void
): Promise<void> =>
  openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const transaction = db.transaction([RECORDS, FILES, RETIRED], mode);
        execute(
          transaction.objectStore(RECORDS),
          transaction.objectStore(FILES),
          transaction.objectStore(RETIRED)
        );
        // A quota failure aborts at commit, after the request succeeded.
        transaction.oncomplete = () => resolve();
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
 * Writes a submission down when the user sends it: the record, and each file
 * not handed over yet, once. Checked in the same transaction against the
 * sign-ins that ended: a view that writes after its sign-in was signed out,
 * in any tab, writes nothing.
 */
export const putJournalRecord = (record: JournalRecord): Promise<void> => {
  const stored: StoredRecord = {
    ...record,
    files: record.files.map((file) => {
      const kept = { ...file };
      delete kept.blob;
      return kept;
    }),
  };
  return transact('readwrite', (records, files, retired) => {
    const write = () => {
      records.put(stored);
      record.files.forEach((file, index) => {
        if (file.blob && index >= record.issued) {
          files.add(file.blob, fileKey(record.account, record.entryId, index));
        }
      });
    };
    if (record.signIn === undefined) {
      write();
      return;
    }
    const ended = retired.get(record.signIn);
    ended.onsuccess = () => {
      if (ended.result === undefined) write();
    };
  });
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

/** Records that `issued` events are handed over, and deletes their files. */
export const markJournalIssued = async (
  account: string,
  entryId: string,
  issued: number,
  signIn?: string
): Promise<void> => {
  await transact('readwrite', (records, files) => {
    const request = records.get(recordKey(account, entryId));
    request.onsuccess = () => {
      const record = request.result as StoredRecord | undefined;
      if (!record || (signIn !== undefined && record.signIn !== signIn)) return;
      records.put({ ...record, issued, recovered: false });
      if (issued > 0) {
        files.delete(
          IDBKeyRange.bound(
            fileKey(account, entryId, 0),
            fileKey(account, entryId, issued),
            false,
            true
          )
        );
      }
    };
  });
};

export const deleteJournalRecord = (
  account: string,
  entryId: string,
  signIn?: string
): Promise<void> =>
  transact('readwrite', (records, files) => {
    const remove = () => {
      records.delete(recordKey(account, entryId));
      files.delete(recordFiles(account, entryId));
    };
    if (signIn === undefined) {
      remove();
    } else {
      const current = records.get(recordKey(account, entryId));
      current.onsuccess = () => {
        if ((current.result as StoredRecord | undefined)?.signIn === signIn) remove();
      };
    }
  });

const recoveryBarriers = new Map<string, Promise<void>>();

const recoverJournal = async ({ account, signIn, deviceId, previous }: SignInRecovery) => {
  await transact('readwrite', (records, _files, retired) => {
    previous.forEach((value) => retired.put({ at: Date.now() }, value));
    const request = records.index(ACCOUNT_INDEX).openCursor(IDBKeyRange.only(account));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const record = cursor.value as StoredRecord;
      if (record.signIn && previous.includes(record.signIn)) {
        cursor.update({ ...record, signIn, deviceId, tabId: '', recovered: true });
      }
      cursor.continue();
    };
  });
};

onSignInRecovered((recovery) => {
  const previous = recoveryBarriers.get(recovery.account);
  const barrier = (previous ?? Promise.resolve()).then(() => recoverJournal(recovery));
  recoveryBarriers.set(recovery.account, barrier);
  barrier.then(() => {
    if (recoveryBarriers.get(recovery.account) === barrier)
      recoveryBarriers.delete(recovery.account);
  }, journalError);
});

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

/** A submission another tab of this device made and has not handed over. */
export type OtherTabSubmission = {
  tabId: string;
  entryId: string;
  roomId: string;
  createdAt: number;
  /** Its tab is gone: the next tab to take up the account's records sends it. */
  left: boolean;
};

/**
 * The account's submissions that another tab still has to hand over to the
 * backend, failed ones too, oldest first: what a message of this tab to the
 * same room, sent later, waits behind. Those of a tab that is gone are marked:
 * taking up the account's records makes them this tab's. Without Web Locks
 * nothing tells the tabs apart, and nothing is answered.
 */
export const otherTabsSubmissions = async (account: string): Promise<OtherTabSubmission[]> => {
  const manager = locks();
  if (!manager) return [];
  const open = await openTabs(manager);
  const found: OtherTabSubmission[] = [];
  await transact('readonly', (records) => {
    const request = records.index(ACCOUNT_INDEX).openCursor(IDBKeyRange.only(account));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const record = cursor.value as StoredRecord;
      if (record.tabId !== TAB_ID && record.issued < record.txnIds.length) {
        const { tabId, entryId, roomId, createdAt } = record;
        found.push({ tabId, entryId, roomId, createdAt, left: !open.has(tabId) });
      }
      cursor.continue();
    };
  });
  return found.sort((a, b) => a.createdAt - b.createdAt);
};

/**
 * Resolves once the tab is gone: its lock is free. Asking holds nothing up:
 * the lock is let go the moment it is granted.
 */
export const tabGone = (tabId: string, signal: AbortSignal): Promise<void> => {
  const manager = locks();
  if (!manager) return Promise.resolve();
  return manager.request(tabLockName(tabId), { signal }, () => undefined).then(() => undefined);
};

/**
 * Tells the account's other tabs that its submissions changed: one was
 * made, written down, handed over, removed or let go.
 */
const CHANNEL = 'dirac-submissions';
export const announceSubmissions = (account: string): void => {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage({ account });
  channel.close();
};

/** Calls `heard` whenever another tab announces a change of the account's submissions. */
export const onSubmissionsAnnounced = (account: string, heard: () => void): (() => void) => {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<{ account?: string }>) => {
    if (event.data?.account === account) heard();
  };
  return () => channel.close();
};

/**
 * The account's records written by this session that no open tab works on,
 * oldest first, now this tab's, with those this tab already had, and the
 * files they have left. Those of an earlier session are deleted: what it
 * queued is not sent by a later one. So is every record older than
 * `MAX_JOURNAL_AGE_MS`, of any account, and any file without a record.
 *
 * The records are read and taken in one transaction, and only a record whose
 * tab changes is written: nothing written meanwhile (a cancel, an event
 * handed over, a logout) is undone by an older copy.
 */
export const takeJournalRecords = async (
  account: string,
  deviceId: string,
  signIn?: string
): Promise<JournalRecord[]> => {
  await recoveryBarriers.get(account);
  holdTabLock();
  const manager = locks();
  const take = async (): Promise<JournalRecord[]> => {
    // Asked before the transaction, which would end while waiting. Without
    // locks (an older webview) there is no telling tabs apart: the apps have
    // one window, and a browser this old is rare.
    const open = manager ? await openTabs(manager) : new Set<string>();
    const oldest = Date.now() - MAX_JOURNAL_AGE_MS;
    const taken: JournalRecord[] = [];
    // The records that stay, for sweeping files left without one.
    const kept = new Set<string>();
    await transact('readwrite', (records, files) => {
      const fetchFiles = (record: StoredRecord): JournalRecord => {
        const mine: JournalRecord = { ...record, files: record.files.map((file) => ({ ...file })) };
        mine.files.forEach((file, index) => {
          if (index < record.issued) return;
          const request = files.get(fileKey(record.account, record.entryId, index));
          request.onsuccess = () => {
            Object.assign(file, { blob: request.result as Blob | undefined });
          };
        });
        return mine;
      };
      const sweep = () => {
        const request = files.openKeyCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const [owner, entryId] = cursor.key as [string, string, number];
          if (!kept.has(recordKey(owner, entryId))) files.delete(cursor.key);
          cursor.continue();
        };
      };
      const request = records.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          sweep();
          return;
        }
        const record = cursor.value as StoredRecord;
        if (
          record.createdAt < oldest ||
          (record.account === account &&
            (record.deviceId !== deviceId ||
              (signIn !== undefined && record.signIn !== undefined && record.signIn !== signIn)))
        ) {
          cursor.delete();
          files.delete(recordFiles(record.account, record.entryId));
        } else {
          kept.add(record.key);
          if (record.account !== account) {
            // Another account's, left as it is.
          } else if (record.tabId === TAB_ID) {
            taken.push(fetchFiles(record));
          } else if (!open.has(record.tabId)) {
            const mine = { ...record, tabId: TAB_ID };
            cursor.update(mine);
            taken.push(fetchFiles(mine));
          }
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
    await transact('readwrite', (records) => {
      const request = records.index(ACCOUNT_INDEX).openCursor(IDBKeyRange.only(account));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as StoredRecord;
        // No tab has this ID.
        if (record.tabId === TAB_ID) cursor.update({ ...record, tabId: '' });
        cursor.continue();
      };
    });
  };
  if (!manager) return release();
  return manager.request(takeLockName(account), release);
};

/** How long a sign-in that ended is remembered: longer than any record lives. */
const RETIRED_KEPT_MS = 4 * MAX_JOURNAL_AGE_MS;

/**
 * Deletes every record of the sign-in `signIn` of `account`, with its files,
 * and those of the account written for no sign-in, and records that the
 * sign-in ended in the same transaction: a view of it that writes later, in
 * any tab, writes nothing. Without `signIn`, every record of the account
 * goes. With `retire` false the sign-in is not recorded as ended (a sign-out
 * not yet taken, which may fail and leave it working). Never a record of
 * another sign-in of the account. Settles once that is committed; a sign-out
 * waits for it.
 */
export const purgeSignIn = async (
  account: string,
  signIn: string | undefined,
  { retire = true }: { retire?: boolean } = {}
): Promise<void> => {
  await recoveryBarriers.get(account);
  await transact('readwrite', (records, files, retired) => {
    if (signIn !== undefined && retire) retired.put({ at: Date.now() }, signIn);
    const request = records.index(ACCOUNT_INDEX).openCursor(IDBKeyRange.only(account));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const record = cursor.value as StoredRecord;
      if (signIn === undefined || record.signIn === undefined || record.signIn === signIn) {
        cursor.delete();
        files.delete(recordFiles(record.account, record.entryId));
      }
      cursor.continue();
    };
  });
};

/** Deletes every record of the account, with its files. */
export const purgeJournal = (account: string): Promise<void> => purgeSignIn(account, undefined);

/**
 * Deletes every record of a sign-in the account list no longer holds, with
 * its files: one that ended while no page ran. Only records written before
 * `before`, when the list was read: a sign-in that started since is not in
 * it and keeps its own. Records from before sign-ins had IDs go by account.
 */
export const purgeJournalExcept = async (
  signInOf: ReadonlyMap<string, string | undefined>,
  before: number
): Promise<void> => {
  await Promise.all(recoveryBarriers.values());
  await transact('readwrite', (records, files, retired) => {
    const request = records.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const record = cursor.value as StoredRecord;
      // An account listed before its slot read which sign-in it holds keeps
      // its records until that is known.
      const gone =
        !signInOf.has(record.account) ||
        (record.signIn !== undefined &&
          signInOf.get(record.account) !== undefined &&
          signInOf.get(record.account) !== record.signIn);
      if (gone && record.createdAt < before) {
        cursor.delete();
        files.delete(recordFiles(record.account, record.entryId));
      }
      cursor.continue();
    };
    const old = retired.openCursor();
    old.onsuccess = () => {
      const cursor = old.result;
      if (!cursor) return;
      const { at } = cursor.value as { at: number };
      if (at < Date.now() - RETIRED_KEPT_MS) cursor.delete();
      cursor.continue();
    };
  });
};

/** The journal is a safety net: failing to write it never stops a send. */
export const journalError = (error: unknown) => {
  console.warn('[Outbox] Could not write the submission down:', error);
};

// The plaintext of a sign-in that ended goes in every view, and what a view
// finds of sign-ins that ended while none ran goes as it starts, or once a
// listed slot has read which sign-in it holds.
onSignInsChanged(({ ended, signInOf, initial, learned }) => {
  ended.forEach(({ account, signIn }) => {
    purgeSignIn(account, signIn).catch(journalError);
  });
  if (initial || learned) purgeJournalExcept(signInOf, Date.now()).catch(journalError);
});
