import test from 'node:test';
import assert from 'node:assert/strict';
import { handStoredChoice } from './storedChoice';

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

test('every running account has the stored choice, once', async () => {
  const handed = new Set<string>();
  const sent: string[] = [];
  const send = async (account: string) => {
    sent.push(account);
  };
  const accounts = [
    { account: '@a:x', phase: 'ready' as const },
    { account: '@b:x', phase: 'ready' as const },
    { account: 'pending:3', phase: 'pending' as const },
  ];
  handStoredChoice(accounts, handed, send, () => undefined);
  handStoredChoice(accounts, handed, send, () => undefined);
  await settle();
  assert.deepEqual(sent, ['@a:x', '@b:x']);

  // An account that stopped has it again when it is back.
  handStoredChoice([accounts[0]], handed, send, () => undefined);
  handStoredChoice(accounts, handed, send, () => undefined);
  await settle();
  assert.deepEqual(sent, ['@a:x', '@b:x', '@b:x']);
});

test('an account that could not take the choice has it again', async () => {
  const handed = new Set<string>();
  let failures = 0;
  let calls = 0;
  const send = async () => {
    calls += 1;
    if (calls === 1) throw new Error('not yet');
  };
  const accounts = [{ account: '@a:x', phase: 'ready' as const }];
  handStoredChoice(accounts, handed, send, () => {
    failures += 1;
  });
  await settle();
  assert.equal(failures, 1);
  handStoredChoice(accounts, handed, send, () => undefined);
  await settle();
  assert.equal(calls, 2);
  assert.ok(handed.has('@a:x'));
});
