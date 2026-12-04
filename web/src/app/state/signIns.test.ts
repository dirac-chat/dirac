import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../backend/protocol.gen';
import { isSignInRetired, onSignInsChanged, SignInsChange, watchSignIns } from './signIns';

const summary = (slot: string, account: string, phase?: string, signIn?: string): AccountSummary =>
  ({ slot, account, phase: phase ?? 'ready', signIn } as AccountSummary);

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

test('a sign-in replaced by another of the same user ends, on its slot or another', () => {
  let accounts: AccountSummary[] = [summary('s1', '@a:example.org', 'ready', 'first')];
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
  // Signed out and in again on the same slot, seen as one change.
  accounts = [summary('s1', '@a:example.org', 'ready', 'second')];
  notify();
  assert.deepEqual(heard[heard.length - 1]?.ended, [
    { account: '@a:example.org', slot: 's1', signIn: 'first' },
  ]);
  assert.ok(isSignInRetired('first'));
  assert.ok(!isSignInRetired('second'));
  // Removed, and the same user signed in on another slot at once.
  accounts = [summary('s2', '@a:example.org', 'ready', 'third')];
  notify();
  assert.deepEqual(heard[heard.length - 1]?.ended, [
    { account: '@a:example.org', slot: 's1', signIn: 'second' },
  ]);
  assert.deepEqual([...(heard[heard.length - 1]?.listed ?? [])], ['@a:example.org']);
  assert.deepEqual([...(heard[heard.length - 1]?.signInOf ?? [])], [['@a:example.org', 'third']]);
  stopListening();
  stop();
});

test('a slot that reads which sign-in it holds after it was listed ends nothing', () => {
  let accounts: AccountSummary[] = [summary('s1', '@a:example.org', 'restoring')];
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
  assert.deepEqual([...(heard[heard.length - 1]?.signInOf ?? [])], [['@a:example.org', undefined]]);
  accounts = [summary('s1', '@a:example.org', 'ready', 'known')];
  notify();
  const change = heard[heard.length - 1];
  assert.deepEqual(change?.ended, []);
  assert.ok(change?.learned);
  assert.deepEqual([...(change?.signInOf ?? [])], [['@a:example.org', 'known']]);
  assert.ok(!isSignInRetired('known'));
  // Shown again without it for a moment: still that sign-in.
  const before = heard.length;
  accounts = [summary('s1', '@a:example.org', 'ready')];
  notify();
  accounts = [summary('s1', '@a:example.org', 'ready', 'known')];
  notify();
  assert.equal(heard.length, before);
  stopListening();
  stop();
});
