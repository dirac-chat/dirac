import assert from 'node:assert/strict';
import test from 'node:test';
import { KeyedStore } from './replica';
import { keepAccounts } from './keptAccounts';
import type { AccountSummary } from './protocol.gen';

const ME = '@me:example.org';
const row = (summary: Partial<AccountSummary>): AccountSummary =>
  ({
    account: ME,
    slot: 'one',
    phase: 'ready',
    signIn: 'first',
    deviceId: 'DEVICE',
    sync: 'running',
    order: 0,
    unread: { notifications: 2, mentions: 0 },
    ...summary,
  } as AccountSummary);
/** What a hub that just started lists, before the account's worker reported. */
const unreported = row({
  phase: 'restoring',
  signIn: undefined,
  deviceId: undefined,
  sync: 'idle',
  unread: { notifications: 0, mentions: 0 },
});

const accounts = (startsAnew?: (slot: string) => boolean) => {
  const store = new KeyedStore<AccountSummary>('k', 'accounts', {}, undefined, 'account');
  store.keep = keepAccounts(startsAnew);
  const take = (data: AccountSummary[]) => {
    store.enqueue(() => store.applySnapshot({ data, partial: false }));
    store.flush();
  };
  const change = (value: AccountSummary) => {
    store.enqueue(() => store.applyOps([{ op: 'upsert', value }]));
    store.flush();
  };
  return { store, take, change, shown: () => store.get(ME) };
};

test('an account stays as it was while a new backend starts it', () => {
  const { take, change, shown } = accounts();
  take([row({})]);
  take([{ ...unreported, label: 'Work' }]);
  assert.deepEqual(shown(), row({ label: 'Work', deletion: undefined }));
  // What its worker reports before it is ready.
  change(unreported);
  change(row({ phase: 'restoring', sync: 'idle' }));
  assert.equal(shown()?.phase, 'ready');
  assert.equal(shown()?.signIn, 'first');
  assert.equal(shown()?.deviceId, 'DEVICE');
  const back = row({ unread: { notifications: 3, mentions: 0 } });
  change(back);
  assert.deepEqual(shown(), back);
  // From here on the account starting again is the user's own act.
  change(row({ phase: 'restoring' }));
  assert.equal(shown()?.phase, 'restoring');
});

test('an account stays as it was while its new worker starts it, beside others', () => {
  let anew = true;
  const { take, change, shown } = accounts((slot) => anew && slot === 'one');
  take([row({})]);
  change(row({ phase: 'restoring', sync: 'idle' }));
  assert.equal(shown()?.phase, 'ready');
  anew = false;
  change(row({ phase: 'restoring', sync: 'connecting' as never }));
  assert.equal(shown()?.phase, 'ready', 'the same start');
  change(row({ sync: 'connecting' as never }));
  assert.equal(shown()?.sync, 'connecting');
  // A clear of the cache, the user's own act, covers the client.
  change(row({ phase: 'restoring' }));
  assert.equal(shown()?.phase, 'restoring');
});

test('an account that did not come back, or holds another sign-in, shows as reported', () => {
  (
    [
      { phase: 'failed' },
      { phase: 'restoring', signIn: 'second' },
      { phase: 'restoring', slot: 'two' },
      { phase: 'restoring', attention: 'loggedOut' },
      { phase: 'restoring', cleaning: { removing: true, running: true, deleted: false } },
    ] as Partial<AccountSummary>[]
  ).forEach((report) => {
    const { take, change, shown } = accounts();
    take([row({})]);
    take([unreported]);
    change(row(report));
    assert.deepEqual(shown(), row(report));
  });
});

test('an account gone from the list goes, and a first list is taken as it is', () => {
  const { store, take, shown } = accounts();
  take([unreported]);
  assert.deepEqual(shown(), unreported);
  take([row({})]);
  take([]);
  assert.equal(store.size, 0);
});
