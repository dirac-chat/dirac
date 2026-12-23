// Runs the journal against fake-indexeddb. Each fresh import of the module is
// a tab of its own, with its own ID; they share the database and Node's
// `navigator.locks`, where each holds its tab lock as a browser tab would.
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { watchSignIns } from '../signIns';

type Journal = typeof import('./journal');

Object.assign(globalThis, { window: globalThis });

let tabs = 0;
const openTab = async (): Promise<Journal> => {
  tabs += 1;
  return import(`./journal.ts?tab=${tabs}`);
};

const DAY = 24 * 60 * 60 * 1000;
const DEVICE = 'DEVICE';
let accounts = 0;
const newAccount = () => {
  accounts += 1;
  return `@user${accounts}:example.org`;
};

const write = (tab: Journal, account: string, entryId: string, createdAt = Date.now()) =>
  tab.putJournalRecord(
    tab.newJournalRecord(account, DEVICE, entryId, {
      kind: 'text',
      roomId: '!room:example.org',
      createdAt,
      txnIds: [`txn-${entryId}`],
      issued: 0,
      files: [],
    })
  );

const ids = (records: { entryId: string }[]) => records.map((record) => record.entryId);

const openRaw = (version?: number, upgrade?: (db: IDBDatabase) => void) =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('dirac-submissions', version);
    request.onupgradeneeded = () => upgrade?.(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** The keys in one of the journal's stores, read beside the journal. */
const keysIn = async (storeName: string): Promise<IDBValidKey[]> => {
  const db = await openRaw();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(storeName).objectStore(storeName).getAllKeys();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
};

/** Every value written to the database, by store and way of writing. */
type Write = { store: string; how: 'add' | 'put' | 'update'; blob: boolean };
const writes: Write[] = [];
const holdsBlob = (value: unknown): boolean =>
  value instanceof Blob ||
  (typeof value === 'object' && value !== null && Object.values(value).some(holdsBlob));
const watch = <K extends 'add' | 'put'>(how: K) => {
  const original = IDBObjectStore.prototype[how];
  IDBObjectStore.prototype[how] = function watched(this: IDBObjectStore, value, key) {
    writes.push({ store: this.name, how, blob: holdsBlob(value) });
    return original.call(this, value, key);
  };
};
watch('add');
watch('put');
const originalUpdate = IDBCursor.prototype.update;
IDBCursor.prototype.update = function watched(this: IDBCursor, value) {
  const { source } = this;
  const store = source instanceof IDBIndex ? source.objectStore : source;
  writes.push({ store: (store as IDBObjectStore).name, how: 'update', blob: holdsBlob(value) });
  return originalUpdate.call(this, value);
};

const withFiles = (tab: Journal, account: string, entryId: string, contents: string[]) =>
  tab.putJournalRecord(
    tab.newJournalRecord(account, DEVICE, entryId, {
      kind: 'media',
      roomId: '!room:example.org',
      createdAt: Date.now(),
      txnIds: contents.map((_, index) => `txn-${entryId}-${index}`),
      issued: 0,
      files: contents.map((content, index) => ({
        id: `file-${index}`,
        blob: new Blob([content], { type: 'text/plain' }),
        name: `file-${index}.txt`,
        type: 'text/plain',
        metadata: { markedAsSpoiler: false },
      })),
    })
  );

const contentsOf = (record: { files: { blob?: Blob }[] }) =>
  Promise.all(record.files.map((file) => file.blob?.text()));

// First, while the database is not there yet.
test('a database of the first layout, files inside the records, is dropped', async () => {
  const old = await openRaw(1, (db) => {
    db.createObjectStore('submissions', { keyPath: 'key' }).createIndex('account', 'account');
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = old.transaction('submissions', 'readwrite');
    transaction.objectStore('submissions').put({
      key: '@old:example.org old',
      account: '@old:example.org',
      deviceId: DEVICE,
      tabId: '',
      entryId: 'old',
      kind: 'media',
      roomId: '!room:example.org',
      createdAt: Date.now(),
      txnIds: ['txn-old'],
      issued: 0,
      files: [{ id: 'f', blob: new Blob(['old']), name: 'old', type: '', metadata: {} }],
    });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  old.close();
  const tab = await openTab();
  assert.deepEqual(await tab.takeJournalRecords('@old:example.org', DEVICE), []);
  assert.deepEqual(await keysIn('submissions'), []);
});

// WebKit cannot read a stored file again, until the browser restarts, once
// the value holding it was rewritten.
test('a file is written once, apart from its record, and deleted with it', async () => {
  writes.length = 0;
  const account = newAccount();
  const first = await openTab();
  await withFiles(first, account, 'files', ['one', 'two', 'three']);
  await first.markJournalIssued(account, 'files', 1);
  // The files handed over are gone, the others stay.
  assert.deepEqual(await keysIn('files'), [
    [account, 'files', 1],
    [account, 'files', 2],
  ]);
  // Another tab takes the record up, with the files it has left; their
  // places are kept.
  await first.releaseJournalRecords(account, () => false);
  const second = await openTab();
  const [taken] = await second.takeJournalRecords(account, DEVICE);
  assert.equal(taken.issued, 1);
  assert.deepEqual(await contentsOf(taken), [undefined, 'two', 'three']);
  await second.markJournalIssued(account, 'files', 2);
  await second.releaseJournalRecords(account, () => false);
  const [again] = await first.takeJournalRecords(account, DEVICE);
  assert.deepEqual(await contentsOf(again), [undefined, undefined, 'three']);

  // Withdrawn: the record goes, and its file with it.
  await first.deleteJournalRecord(account, 'files');
  assert.deepEqual(await keysIn('files'), []);

  // An account removed takes its files along; another account's stay.
  const other = newAccount();
  await withFiles(first, account, 'removed', ['gone']);
  await withFiles(first, other, 'staying', ['kept']);
  await first.purgeJournal(account);
  assert.deepEqual(await keysIn('files'), [[other, 'staying', 0]]);
  await first.deleteJournalRecord(other, 'staying');

  assert.ok(writes.length > 0);
  writes.forEach((made) => {
    if (made.store === 'files') assert.equal(made.how, 'add', JSON.stringify(made));
    else assert.equal(made.blob, false, `a record holds a file: ${JSON.stringify(made)}`);
  });
});

// A private window of WebKit keeps no files, and stops the whole database when
// one is refused after another change of the same transaction.
test('the files are written before anything else', async () => {
  writes.length = 0;
  const account = newAccount();
  const tab = await openTab();
  await withFiles(tab, account, 'first', ['one', 'two']);
  assert.deepEqual(
    writes.map(({ store }) => store),
    ['files', 'files', 'submissions']
  );
  await tab.purgeJournal(account);
});

test('where the browser refuses files, their bytes are kept, and come back as files', async () => {
  const account = newAccount();
  const first = await openTab();
  const { add } = IDBObjectStore.prototype;
  let refused = 0;
  IDBObjectStore.prototype.add = function refusing(this: IDBObjectStore, value, key) {
    if (value instanceof Blob) {
      refused += 1;
      // As WebKit does, whose request fails, and the transaction with it.
      const { transaction } = this;
      const request = add.call(this, 'refused', key);
      if (refused === 1) queueMicrotask(() => transaction.abort());
      Object.defineProperty(transaction, 'error', {
        configurable: true,
        value: new DOMException('Error preparing Blob/File data', 'UnknownError'),
      });
      return request;
    }
    return add.call(this, value, key);
  };
  try {
    await withFiles(first, account, 'refused', ['one', 'two']);
    assert.ok(refused > 0);
    const before = refused;
    await withFiles(first, account, 'again', ['three']);
    assert.equal(refused, before, 'a browser that refused once is not asked again');
  } finally {
    IDBObjectStore.prototype.add = add;
  }
  await first.releaseJournalRecords(account, () => false);
  const second = await openTab();
  const taken = await second.takeJournalRecords(account, DEVICE);
  assert.deepEqual((await Promise.all(taken.map(contentsOf))).flat().sort(), [
    'one',
    'three',
    'two',
  ]);
  await second.purgeJournal(account);
});

test('a database that stops answering is given up on, and asked anew the next time', async () => {
  const account = newAccount();
  const tab = await openTab();
  const { transaction: begin } = IDBDatabase.prototype;
  const later = globalThis.setTimeout;
  IDBDatabase.prototype.transaction = function silent(this: IDBDatabase, ...args) {
    const transaction = begin.apply(this, args);
    ['oncomplete', 'onabort'].forEach((name) =>
      Object.defineProperty(transaction, name, { set: () => undefined })
    );
    return transaction;
  };
  globalThis.setTimeout = ((run: () => void, ms?: number) =>
    later(run, ms === 10_000 ? 50 : ms)) as typeof setTimeout;
  try {
    await assert.rejects(write(tab, account, 'unanswered'), /does not answer/);
  } finally {
    IDBDatabase.prototype.transaction = begin;
    globalThis.setTimeout = later;
  }
  await write(tab, account, 'answered');
  const taken = ids(await tab.takeJournalRecords(account, DEVICE));
  assert.ok(taken.includes('answered'));
  await tab.purgeJournal(account);
});

test('a file left without its record is deleted', async () => {
  const account = newAccount();
  const tab = await openTab();
  const db = await openRaw();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('files', 'readwrite');
    transaction.objectStore('files').add(new Blob(['lost']), [account, 'lost', 0]);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  db.close();
  await tab.takeJournalRecords(account, DEVICE);
  assert.deepEqual(await keysIn('files'), []);
});

test("a tab that lets go of an account's records leaves them to another tab", async () => {
  const account = newAccount();
  const first = await openTab();
  const second = await openTab();
  await write(first, account, 'mine');
  assert.deepEqual(ids(await first.takeJournalRecords(account, DEVICE)), ['mine']);

  // The first tab is open and works on it.
  assert.deepEqual(await second.takeJournalRecords(account, DEVICE), []);

  // It shows the account again before letting go: it keeps the record.
  await first.releaseJournalRecords(account, () => true);
  assert.deepEqual(await second.takeJournalRecords(account, DEVICE), []);

  // It shows another account.
  await first.releaseJournalRecords(account, () => false);
  assert.deepEqual(ids(await second.takeJournalRecords(account, DEVICE)), ['mine']);
  assert.deepEqual(await first.takeJournalRecords(account, DEVICE), []);
});

test('a take answered after the tab let go of the account still leaves the records to another tab', async () => {
  const account = newAccount();
  const first = await openTab();
  const second = await openTab();
  await write(second, account, 'late');

  // The first tab starts taking the account's records up: the question which
  // tabs are open is held.
  const { locks } = navigator;
  const query = locks.query.bind(locks);
  let answer = () => {};
  const asked = new Promise<void>((resolve) => {
    locks.query = () =>
      new Promise((answered) => {
        answer = () => {
          locks.query = query;
          answered(query());
        };
        resolve();
      });
  });
  const taking = first.takeJournalRecords(account, DEVICE);
  await asked;

  // It shows another account before the answer comes, and lets go.
  const releasing = first.releaseJournalRecords(account, () => false);
  answer();
  assert.deepEqual(ids(await taking), ['late']);
  await releasing;

  // The take, answered late, did not keep the record from the other tab.
  assert.deepEqual(ids(await second.takeJournalRecords(account, DEVICE)), ['late']);
});

test("another tab's submissions are what a later message of this tab waits behind", async () => {
  const account = newAccount();
  const mine = await openTab();
  const other = await openTab();
  const closed = await openTab();
  // Taking up holds a tab's lock, as a tab showing the account does; the
  // closed tab never did.
  await mine.takeJournalRecords(account, DEVICE);
  await other.takeJournalRecords(account, DEVICE);
  const now = Date.now();
  await write(other, account, 'open', now - 3);
  await write(closed, account, 'left', now - 2);
  await write(mine, account, 'own', now - 1);

  const seen = async () =>
    (await mine.otherTabsSubmissions(account)).map((found) => [found.entryId, found.left]);
  assert.deepEqual(await seen(), [
    ['open', false],
    ['left', true],
  ]);

  // One handed over entirely holds nothing back.
  await other.markJournalIssued(account, 'open', 1);
  assert.deepEqual(await seen(), [['left', true]]);

  // A closed tab is gone at once; an open one is not.
  const controller = new AbortController();
  await mine.tabGone(closed.TAB_ID, controller.signal);
  let otherGone = false;
  mine.tabGone(other.TAB_ID, controller.signal).then(
    () => {
      otherGone = true;
    },
    () => undefined
  );
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  assert.equal(otherGone, false);
  controller.abort();
});

test('a submission the user took back holds nothing up, and is found so again', async () => {
  const account = newAccount();
  const mine = await openTab();
  const other = await openTab();
  await other.takeJournalRecords(account, DEVICE);
  await write(other, account, 'back');
  await other.markJournalWithdrawn(account, 'back');
  assert.deepEqual(await mine.otherTabsSubmissions(account), []);
  const [record] = await other.takeJournalRecords(account, DEVICE);
  assert.equal(record.withdrawn, true);
  // Of one that is gone nothing is written down.
  await other.markJournalWithdrawn(account, 'gone');
  assert.deepEqual(ids(await other.takeJournalRecords(account, DEVICE)), ['back']);
});

test('a submission older than seven days is deleted, in any account', async () => {
  const account = newAccount();
  const other = newAccount();
  const tab = await openTab();
  const now = Date.now();
  await write(tab, account, 'recent', now - 6 * DAY);
  await write(tab, account, 'stale', now - 8 * DAY);
  await write(tab, other, 'elsewhere', now - 8 * DAY);
  await write(tab, other, 'kept', now - DAY);

  assert.deepEqual(ids(await tab.takeJournalRecords(account, DEVICE)), ['recent']);
  // The other account's stale record went too; its recent one is left.
  assert.deepEqual(ids(await tab.takeJournalRecords(other, DEVICE)), ['kept']);
});

test("a stale submission's files go with it", async () => {
  const account = newAccount();
  const tab = await openTab();
  await tab.putJournalRecord(
    tab.newJournalRecord(account, DEVICE, 'stale', {
      kind: 'media',
      roomId: '!room:example.org',
      createdAt: Date.now() - 8 * DAY,
      txnIds: ['txn-stale'],
      issued: 0,
      files: [
        {
          id: 'file',
          blob: new Blob(['old']),
          name: 'old.txt',
          type: 'text/plain',
          metadata: { markedAsSpoiler: false },
        },
      ],
    })
  );
  assert.deepEqual(await keysIn('files'), [[account, 'stale', 0]]);
  assert.deepEqual(await tab.takeJournalRecords(account, DEVICE), []);
  assert.deepEqual(await keysIn('files'), []);
});

const writeFor = (
  tab: Journal,
  account: string,
  signIn: string,
  entryId: string,
  createdAt = Date.now()
) =>
  tab.putJournalRecord(
    tab.newJournalRecord(account, DEVICE, entryId, {
      signIn,
      kind: 'media',
      roomId: '!room:example.org',
      createdAt,
      txnIds: [`txn-${entryId}`],
      issued: 0,
      files: [
        {
          id: 'file',
          blob: new Blob(['plaintext']),
          name: 'a.txt',
          type: 'text/plain',
          metadata: { markedAsSpoiler: false },
        },
      ],
    })
  );

const ownedBy = async (account: string) =>
  (await keysIn('submissions')).filter((key) => String(key).startsWith(`${account} `)).length;
const filesOf = async (account: string) =>
  (await keysIn('files')).filter((key) => (key as string[])[0] === account).length;

test("a sign-out deletes its sign-in's records and files, and nothing of it is written after, in any tab", async () => {
  const account = newAccount();
  const first = await openTab();
  const second = await openTab();
  await writeFor(first, account, 'old', 'old');
  assert.equal(await filesOf(account), 1);

  await first.purgeSignIn(account, 'old');
  assert.equal(await ownedBy(account), 0);
  assert.equal(await filesOf(account), 0);
  // A view of the old sign-in, in another tab, writes late: nothing lands.
  await writeFor(second, account, 'old', 'late');
  assert.equal(await ownedBy(account), 0);
  assert.equal(await filesOf(account), 0);
  // The same user signed in again keeps what it writes.
  await writeFor(second, account, 'new', 'new');
  assert.equal(await ownedBy(account), 1);
  await first.purgeSignIn(account, 'old');
  assert.equal(await ownedBy(account), 1, 'a later sign-in of the same user keeps its records');
  assert.equal(await filesOf(account), 1);
  await first.purgeSignIn(account, 'new');
});

test('the start sweeps records of sign-ins no longer listed, never those written after it read the list', async () => {
  const account = newAccount();
  const tab = await openTab();
  const listedAt = Date.now();
  await writeFor(tab, account, 'gone', 'gone', listedAt - 1000);
  await writeFor(tab, account, 'started', 'started', listedAt + 1000);
  await writeFor(tab, account, 'listed', 'listed', listedAt - 1000);
  // At a start the account shows before its slot read which sign-in it
  // holds: nothing of it goes yet.
  await tab.purgeJournalExcept(new Map([[account, undefined]]), listedAt);
  assert.equal(await ownedBy(account), 3);
  await tab.purgeJournalExcept(new Map([[account, 'listed']]), listedAt);
  const left = (await keysIn('submissions')).filter((key) => String(key).startsWith(`${account} `));
  assert.deepEqual(left.map(String).sort(), [`${account} listed`, `${account} started`]);
  assert.equal(await filesOf(account), 2);
  await tab.purgeJournalExcept(new Map(), listedAt + 2000);
  assert.equal(await ownedBy(account), 0, 'an account no longer listed');
});

// Last: once a view has looked at the account list, every tab opened later
// hears what it holds.
test('a sign-in that ended takes its records along in every tab, and one that ended while no tab ran goes at the next start', async () => {
  const { watchSignIns } = await import('../signIns');
  const [gone, kept, ended] = [newAccount(), newAccount(), newAccount()];
  const first = await openTab();
  const second = await openTab();
  await write(first, gone, 'gone');
  await write(first, kept, 'kept');
  await write(second, ended, 'ended');
  const summary = (slot: string, account: string) =>
    ({ slot, account, phase: 'ready' } as AccountSummary);
  let listedNow = [summary('s1', kept), summary('s2', ended)];
  let notify = () => {};
  const stop = watchSignIns(
    () => listedNow,
    (listener) => {
      notify = listener;
      return () => {};
    }
  );
  const owners = async () =>
    new Set((await keysIn('submissions')).map((key) => String(key).split(' ')[0]));
  // The purges run on their own; looked at until done.
  const until = async (done: (left: Set<string>) => boolean, tries = 100): Promise<Set<string>> => {
    const left = await owners();
    if (done(left) || tries === 0) return left;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    return until(done, tries - 1);
  };
  assert.ok(!(await until((left) => !left.has(gone))).has(gone), 'gone before the start');

  listedNow = [summary('s1', kept)];
  notify();
  const left = await until((now) => !now.has(ended));
  assert.ok(!left.has(ended), 'ended in another tab');
  assert.ok(left.has(kept));
  stop();
});

test('a late tab takes up a recovered submission and its file under the new sign-in', async () => {
  const account = newAccount();
  const old = 'retired-for-recovery';
  const signIn = 'replacement-for-recovery';
  const deviceId = 'REPLACEMENT';
  const previous = await openTab();
  await writeFor(previous, account, old, 'kept');

  const stop = watchSignIns(
    () => [
      {
        account,
        slot: 'kept-slot',
        phase: 'ready',
        deviceId,
        signIn,
        replacedSignIns: [old],
      } as AccountSummary,
    ],
    () => () => undefined
  );
  const late = await openTab();
  await late.releaseJournalRecords(account, () => false);
  const [record] = await previous.takeJournalRecords(account, deviceId, signIn);
  assert.equal(record?.signIn, signIn);
  assert.equal(record?.recovered, true);
  assert.deepEqual(record?.txnIds, ['txn-kept']);
  assert.equal(await record?.files[0].blob?.text(), 'plaintext');
  await previous.deleteJournalRecord(account, 'kept', old);
  assert.equal(await filesOf(account), 1);
  await previous.releaseJournalRecords(account, () => false);
  assert.deepEqual(ids(await late.takeJournalRecords(account, deviceId, signIn)), ['kept']);
  await late.purgeSignIn(account, signIn);
  assert.equal(await filesOf(account), 0);
  stop();
});
