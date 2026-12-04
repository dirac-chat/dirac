import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../backend/protocol.gen';
import { onSignInsChanged, SignInsChange, watchSignIns } from './signIns';

const summary = (slot: string, account: string, phase = 'ready'): AccountSummary =>
  ({ slot, account, phase } as AccountSummary);

test('every view hears of a sign-in that ended, and of no other change', () => {
  let accounts: AccountSummary[] = [
    summary('s1', '@a:example.org'),
    summary('s2', '@b:example.org'),
    summary('s3', 'pending:s3', 'pending'),
  ];
  let notify = () => {};
  const heard: SignInsChange[] = [];
  const stopListening = onSignInsChanged((change) => heard.push(change));
  const stop = watchSignIns(
    () => accounts,
    (listener) => {
      notify = listener;
      return () => {};
    }
  );
  assert.equal(heard.length, 1);
  assert.ok(heard[0].initial);
  assert.deepEqual([...heard[0].listed].sort(), ['@a:example.org', '@b:example.org']);

  // Unread counts and the like change nothing.
  accounts = [...accounts];
  notify();
  assert.equal(heard.length, 1);

  // @a signed out, and the pending slot signed in as @c.
  accounts = [summary('s2', '@b:example.org'), summary('s3', '@c:example.org')];
  notify();
  assert.deepEqual(heard[1].ended, [{ account: '@a:example.org', slot: 's1' }]);
  assert.ok(!heard[1].initial);

  // A listener that comes later hears what is listed.
  const late: SignInsChange[] = [];
  onSignInsChanged((change) => late.push(change))();
  assert.deepEqual([...late[0].listed].sort(), ['@b:example.org', '@c:example.org']);
  stopListening();
  stop();
});
