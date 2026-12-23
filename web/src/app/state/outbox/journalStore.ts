import { invoke } from '@tauri-apps/api/core';
import { pageKeptByBackend } from '../../../backend/pageStorage';
import type { JournalFile, JournalRecord } from './journal';

/**
 * Where the journal is kept: the browser's database, or, in the desktop app
 * whose backend keeps what the page keeps, a file of the backend's, encrypted
 * as the rest of its data is. The webview's database there is a file in the
 * clear, and would hold the text and files of every message on its way.
 *
 * Both run the same steps: each is given what is kept and answers, at once,
 * what changes, which is committed whole before anything else is read.
 */

/** A record as stored: without its files' contents. */
export type StoredRecord = Omit<JournalRecord, 'files'> & { files: Omit<JournalFile, 'blob'>[] };

/** A file's key: the account, the record's entry and the file's place in it. */
export type FileKey = [account: string, entryId: string, index: number];

export type Kept = {
  records: StoredRecord[];
  /** When each sign-in that ended did. */
  retired: Map<string, number>;
  files: FileKey[];
};

export type Changes = {
  put?: StoredRecord[];
  /** Keys of records to delete. */
  remove?: string[];
  /** Files to delete, each once. */
  removeFiles?: FileKey[];
  retire?: Map<string, number>;
  /** Sign-ins whose end need not be remembered any longer. */
  forget?: string[];
  /** Whether the files handed to the step are kept. */
  keepFiles?: boolean;
  /** Files whose contents are asked for. */
  read?: FileKey[];
};

export type NewFile = { key: FileKey; blob: Blob };
export type Step = (kept: Kept) => Changes;

export type JournalStore = {
  /** Runs a step and settles once it is committed, with the files it asked for, by `fileId`. */
  run: (step: Step, files?: NewFile[]) => Promise<Map<string, Blob>>;
};

export const fileId = (key: FileKey): string => JSON.stringify(key);

const DB_NAME = 'dirac-submissions';
/** The first version kept the files in the records; its data is dropped. */
const DB_VERSION = 3;
const RECORDS = 'submissions';
/** Each file under its `FileKey`. */
const FILES = 'files';
/** Sign-ins that ended, by their ID: nothing of theirs is written again. */
const RETIRED = 'retired';

/**
 * How long a step may take. A browser can stop answering for good: what is to
 * be sent then goes on from the page's memory. A step with files writes them.
 */
const STEP_MS = 10_000;
const STEP_WITH_FILES_MS = 60_000;

const unanswered = () => new Error('the submissions database does not answer');

let dbPromise: Promise<IDBDatabase> | undefined;

const openDb = (): Promise<IDBDatabase> => {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const fail = (error: unknown) => {
      dbPromise = undefined;
      reject(error);
    };
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      fail(error);
      return;
    }
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      fail(unanswered());
    }, STEP_MS);
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (event.oldVersion < 2) {
        // Never in a release: what the first version kept is not sent.
        Array.from(db.objectStoreNames).forEach((name) => db.deleteObjectStore(name));
        const records = db.createObjectStore(RECORDS, { keyPath: 'key' });
        records.createIndex('account', 'account', { unique: false });
        db.createObjectStore(FILES);
      }
      if (event.oldVersion < 3) db.createObjectStore(RETIRED);
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      if (late) {
        db.close();
        return;
      }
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
      clearTimeout(timer);
      if (!late) fail(request.error ?? new Error('could not open the submissions database'));
    };
  });
  return dbPromise;
};

/** A file as it is kept: its bytes where the browser takes no files. */
type StoredFile = Blob | ArrayBuffer;
type FileToStore = { key: FileKey; content: StoredFile };

const runOnce = async (step: Step, added: FileToStore[]): Promise<Map<string, Blob>> => {
  const db = await openDb();
  const contents = new Map<string, Blob>();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction([RECORDS, FILES, RETIRED], 'readwrite');
    const records = transaction.objectStore(RECORDS);
    const files = transaction.objectStore(FILES);
    const retired = transaction.objectStore(RETIRED);
    const allRecords = records.getAll();
    const allFiles = files.getAllKeys();
    const retiredKeys = retired.getAllKeys();
    const retiredValues = retired.getAll();
    let thrown: unknown;
    let givenUp = false;
    const timer = setTimeout(
      () => {
        givenUp = true;
        reject(unanswered());
        // The next step starts over with a connection of its own.
        dbPromise = undefined;
        db.close();
        try {
          transaction.abort();
        } catch {
          // It has ended, without a word.
        }
      },
      added.length > 0 ? STEP_WITH_FILES_MS : STEP_MS
    );
    // Requests answer in order: the last one has them all.
    retiredValues.onsuccess = () => {
      // WebKit still answers in a transaction that was aborted.
      if (givenUp) return;
      try {
        const changes = step({
          records: allRecords.result as StoredRecord[],
          files: allFiles.result as unknown as FileKey[],
          retired: new Map(
            retiredKeys.result.map((key, index) => [
              String(key),
              (retiredValues.result[index] as { at: number }).at,
            ])
          ),
        });
        changes.read?.forEach((key) => {
          const request = files.get(key);
          request.onsuccess = () => {
            const content = request.result as StoredFile | undefined;
            if (content)
              contents.set(fileId(key), content instanceof Blob ? content : new Blob([content]));
          };
        });
        // The files before anything else is written: WebKit, where it keeps
        // no files (a private window), ends the transaction properly only
        // then. After another change it stops the whole database instead.
        if (changes.keepFiles) added.forEach(({ key, content }) => files.add(content, key));
        changes.remove?.forEach((key) => records.delete(key));
        changes.removeFiles?.forEach((key) => files.delete(key));
        changes.put?.forEach((record) => records.put(record));
        changes.retire?.forEach((at, signIn) => retired.put({ at }, signIn));
        changes.forget?.forEach((signIn) => retired.delete(signIn));
      } catch (error) {
        thrown = error;
        transaction.abort();
      }
    };
    // A quota failure aborts at commit, after the request succeeded.
    transaction.oncomplete = () => {
      clearTimeout(timer);
      resolve();
    };
    transaction.onabort = () => {
      clearTimeout(timer);
      reject(thrown ?? transaction.error ?? new Error('the submissions transaction was aborted'));
    };
  });
  return contents;
};

/** Whether this browser refused a file, and then took its bytes. */
let keepsBytes = false;

/**
 * The browser's database. What is kept is read and the changes are made in
 * one transaction over every store, so that no other tab comes between.
 */
export const webviewJournal: JournalStore = {
  run: async (step, added = []) => {
    const bytesOf = () =>
      Promise.all(added.map(async ({ key, blob }) => ({ key, content: await blob.arrayBuffer() })));
    if (added.length === 0) return runOnce(step, []);
    if (keepsBytes) return runOnce(step, await bytesOf());
    try {
      return await runOnce(
        step,
        added.map(({ key, blob }) => ({ key, content: blob }))
      );
    } catch (error) {
      // WebKit's name for a file it will not keep; another failure (no room,
      // a file that is there already) is the same with bytes.
      if (!(error instanceof DOMException) || error.name !== 'UnknownError') throw error;
      const contents = await runOnce(step, await bytesOf());
      keepsBytes = true;
      return contents;
    }
  },
};

const PLUGIN = 'plugin:dirac-host-tauri';
/** The most bytes of a file in one call. */
export const PART_BYTES = 8 * 1024 * 1024;

type BackendChange = {
  place: 'records' | 'retired' | 'files';
  key: string;
  value: string | null;
};

const putFile = async ({ key, blob }: NewFile): Promise<void> => {
  const parts = Math.max(1, Math.ceil(blob.size / PART_BYTES));
  for (let part = 0; part < parts; part += 1) {
    const bytes = new Uint8Array(
      // eslint-disable-next-line no-await-in-loop
      await blob.slice(part * PART_BYTES, (part + 1) * PART_BYTES).arrayBuffer()
    );
    // eslint-disable-next-line no-await-in-loop
    await invoke<void>(`${PLUGIN}|page_journal_put_part`, bytes, {
      headers: {
        'dirac-journal-file': encodeURIComponent(fileId(key)),
        'dirac-journal-part': String(part),
      },
    });
  }
};

const readFile = async (key: FileKey, type: string): Promise<Blob> => {
  const parts: ArrayBuffer[] = [];
  let last = PART_BYTES;
  while (last === PART_BYTES) {
    // eslint-disable-next-line no-await-in-loop
    const part = await invoke<ArrayBuffer>(`${PLUGIN}|page_journal_part`, {
      file: fileId(key),
      part: parts.length,
    });
    parts.push(part);
    last = part.byteLength;
  }
  return new Blob(parts, { type });
};

const runInBackend: JournalStore['run'] = async (step, added = []) => {
  const loaded = await invoke<{
    records: [string, string][];
    retired: [string, string][];
    files: string[];
  }>(`${PLUGIN}|page_journal_load`);
  const kept: Kept = {
    records: loaded.records.map(([, value]) => JSON.parse(value) as StoredRecord),
    retired: new Map(loaded.retired.map(([signIn, at]) => [signIn, Number(at)])),
    files: loaded.files.map((id) => JSON.parse(id) as FileKey),
  };
  const changes = step(kept);
  const contents = new Map<string, Blob>();
  const there = new Set(loaded.files);
  const typeOf = ([account, entryId, index]: FileKey) =>
    kept.records.find((record) => record.account === account && record.entryId === entryId)?.files[
      index
    ]?.type ?? '';
  // eslint-disable-next-line no-restricted-syntax
  for (const key of changes.read ?? []) {
    // eslint-disable-next-line no-await-in-loop
    if (there.has(fileId(key))) contents.set(fileId(key), await readFile(key, typeOf(key)));
  }
  // The files first: one without its record, should the app end in between,
  // goes at the next start.
  if (changes.keepFiles) {
    // eslint-disable-next-line no-restricted-syntax
    for (const file of added) {
      // eslint-disable-next-line no-await-in-loop
      await putFile(file);
    }
  }
  const all: BackendChange[] = [
    ...(changes.remove ?? []).map((key) => ({ place: 'records' as const, key, value: null })),
    ...(changes.removeFiles ?? []).map((key) => ({
      place: 'files' as const,
      key: fileId(key),
      value: null,
    })),
    ...(changes.put ?? []).map((record) => ({
      place: 'records' as const,
      key: record.key,
      value: JSON.stringify(record),
    })),
    ...[...(changes.retire ?? [])].map(([key, at]) => ({
      place: 'retired' as const,
      key,
      value: String(at),
    })),
    ...(changes.forget ?? []).map((key) => ({ place: 'retired' as const, key, value: null })),
  ];
  if (all.length > 0) await invoke<void>(`${PLUGIN}|page_journal_apply`, { changes: all });
  return contents;
};

/**
 * Takes what an earlier version wrote to the webview's database along, then
 * deletes that database and tells the host, which on Windows deletes the
 * files the webview keeps of it at the next start. Cut short, it is done again: what is there by then
 * is written again, under the same keys.
 */
const moveFromWebview = async (): Promise<void> => {
  const names = await indexedDB.databases();
  if (!names.some(({ name }) => name === DB_NAME)) {
    await invoke<void>(`${PLUGIN}|page_journal_moved`);
    return;
  }
  let old: Kept | undefined;
  const contents = await webviewJournal.run((kept) => {
    old = kept;
    return { read: kept.files };
  });
  if (old && (old.records.length > 0 || old.retired.size > 0)) {
    const { records, retired, files } = old;
    await runInBackend(
      () => ({ put: records, retire: retired, keepFiles: true }),
      files.flatMap((key) => {
        const blob = contents.get(fileId(key));
        return blob ? [{ key, blob }] : [];
      })
    );
  }
  const db = await openDb();
  db.close();
  dbPromise = undefined;
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
  await invoke<void>(`${PLUGIN}|page_journal_moved`);
};

let moved: Promise<void> | undefined;
/** The steps of this page, one after the other: the app has one page. */
let turn: Promise<unknown> = Promise.resolve();

/** The desktop app's: a file of the backend's, encrypted as its data is. */
export const backendJournal: JournalStore = {
  run: (step, files) => {
    const mine = turn.then(async () => {
      moved ??= moveFromWebview();
      try {
        await moved;
      } catch (error) {
        moved = undefined;
        throw error;
      }
      return runInBackend(step, files);
    });
    turn = mine.catch(() => undefined);
    return mine;
  },
};

export const journalStore = (): JournalStore =>
  pageKeptByBackend() ? backendJournal : webviewJournal;
