import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import type { AppBackend } from '../../../state/backend';
import { attemptToUse, pendingAccount, ssoAttemptExpired, untilListed } from './pendingAccount';

test('a login never runs on a slot that is signed in or still being cleaned up', async () => {
  const accounts = new Map<string, AccountSummary>();
  const put = (summary: Partial<AccountSummary> & { account: string }) =>
    accounts.set(summary.account, summary as AccountSummary);
  let begun = 0;
  const backend = {
    accounts: {
      get: (account: string) => accounts.get(account),
      all: () => Array.from(accounts.values()),
    },
    client: {
      request: async (method: string) => {
        assert.equal(method, 'accounts.beginLogin');
        begun += 1;
        const account = `pending:new${begun}`;
        put({ account, phase: 'pending' });
        return { account };
      },
    },
  } as unknown as AppBackend;

  // A failed sign-in's slot, still being cleaned up, is passed over.
  put({
    account: 'pending:old',
    phase: 'pending',
    cleaning: { removing: false, running: true, deleted: false },
  });
  assert.equal(await pendingAccount(backend), 'pending:new1');
  assert.equal(await pendingAccount(backend), 'pending:new1', 'kept while blank');

  // Another tab signed in on it: the next login asks for another.
  put({ account: 'pending:new1', phase: 'restoring' });
  assert.equal(await pendingAccount(backend), 'pending:new2');
});

test('a single sign-on that comes back after its login ended logs in nowhere', () => {
  const accounts = new Map<string, AccountSummary>();
  const backend = {
    accounts: {
      get: (account: string) => accounts.get(account),
      all: () => Array.from(accounts.values()),
    },
  } as unknown as AppBackend;
  accounts.set('pending:a', { account: 'pending:a', phase: 'pending' } as AccountSummary);
  assert.equal(ssoAttemptExpired(backend, 'pending:a'), false);
  // Another tab signed in on its slot: listed under the user from then on.
  accounts.delete('pending:a');
  accounts.set('@me:example.org', {
    account: '@me:example.org',
    slot: 'a',
    phase: 'ready',
  } as AccountSummary);
  assert.equal(ssoAttemptExpired(backend, 'pending:a'), true);
  accounts.delete('@me:example.org');
  // Being cleaned up.
  accounts.set('pending:a', {
    account: 'pending:a',
    slot: 'a',
    phase: 'pending',
    cleaning: {},
  } as AccountSummary);
  assert.equal(ssoAttemptExpired(backend, 'pending:a'), true);
  // Forgotten by a backend that started again while the browser was at the
  // provider: the token logs in on a blank login of its own.
  accounts.delete('pending:a');
  assert.equal(ssoAttemptExpired(backend, 'pending:a'), false);
  assert.equal(attemptToUse(backend, 'pending:a'), undefined);
  assert.equal(ssoAttemptExpired(backend, undefined), false, 'none named');
});

test('a login just begun is waited for until the account list names it', async () => {
  const listeners = new Set<() => void>();
  let listed: Partial<AccountSummary>[] = [{ account: 'pending:other', slot: 'other' }];
  const backend = {
    accounts: {
      all: () => listed,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as AppBackend;
  const tell = (...summaries: Partial<AccountSummary>[]) => {
    const told = new Set(summaries.map(({ account }) => account));
    listed = [...listed.filter(({ account }) => !told.has(account)), ...summaries];
    listeners.forEach((listener) => listener());
  };

  let waited = false;
  const waiting = untilListed(backend, 'pending:a').then(() => {
    waited = true;
  });
  tell({ account: 'pending:b', slot: 'b' });
  await new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
  assert.equal(waited, false, 'another one says nothing of it');
  tell({ account: 'pending:a', slot: 'a', phase: 'restoring' });
  await new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
  assert.equal(waited, false, 'listed, but no login can run on it yet');
  tell({ account: 'pending:a', slot: 'a', phase: 'pending' });
  await waiting;
  assert.equal(listeners.size, 0);

  // Listed under who signed in on it: nothing to wait for.
  tell({ account: '@me:example.org', slot: 'c' });
  await untilListed(backend, 'pending:c');
  // One still being restored is waited for however long that takes.
  tell({ account: 'pending:slow', slot: 'slow', phase: 'restoring' });
  let ended = false;
  const slow = untilListed(backend, 'pending:slow', 5).then(() => {
    ended = true;
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  assert.equal(ended, false, 'past the time a list may take');
  tell({ account: 'pending:slow', slot: 'slow', phase: 'failed' });
  await slow;
  // Gone from the list: the wait is over at once.
  tell({ account: 'pending:slow', slot: 'slow', phase: 'restoring' });
  const removed = untilListed(backend, 'pending:slow');
  listed = listed.filter(({ slot }) => slot !== 'slow');
  tell();
  await removed;
  // One that never comes ends the wait.
  await untilListed(backend, 'pending:gone', 5);
  assert.equal(listeners.size, 0);
});
