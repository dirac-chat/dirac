// Runs the journal against fake-indexeddb. Each fresh import of the module is
// a tab of its own, with its own ID; they share the database and Node's
// `navigator.locks`, where each holds its tab lock as a browser tab would.
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';

type Journal = typeof import('./journal');

Object.assign(globalThis, { window: globalThis });

let tabs = 0;
const openTab = async (): Promise<Journal> => {
  tabs += 1;
  return import(`./journal.ts?tab=${tabs}`);
};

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
