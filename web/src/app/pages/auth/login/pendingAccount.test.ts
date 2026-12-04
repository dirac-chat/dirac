import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import type { AppBackend } from '../../../state/backend';
import { pendingAccount } from './pendingAccount';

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
  put({ account: 'pending:old', phase: 'pending', cleaning: { removing: false, running: true } });
  assert.equal(await pendingAccount(backend), 'pending:new1');
  assert.equal(await pendingAccount(backend), 'pending:new1', 'kept while blank');

  // Another tab signed in on it: the next login asks for another.
  put({ account: 'pending:new1', phase: 'restoring' });
  assert.equal(await pendingAccount(backend), 'pending:new2');
});
