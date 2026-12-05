import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../backend/protocol.gen';
import { AppBackend, BackendStartError, waitForAccount } from './backend';

/** A backend whose account list and loss a test drives. */
const fakeBackend = () => {
  const accounts = new Map<string, AccountSummary>();
  const listeners = new Set<() => void>();
  const lost = new Set<(error: BackendStartError) => void>();
  const backend = {
    accounts: {
      get: (account: string) => accounts.get(account),
      all: () => Array.from(accounts.values()),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    onLost: (listener: (error: BackendStartError) => void) => {
      lost.add(listener);
      return () => lost.delete(listener);
    },
  } as unknown as AppBackend;
  const set = (account: string, phase?: string) => {
    if (phase) accounts.set(account, { account, phase } as AccountSummary);
    else accounts.delete(account);
    listeners.forEach((listener) => listener());
  };
  const lose = () => lost.forEach((listener) => listener(new BackendStartError('failed', 'gone')));
  return { backend, set, lose, listeners, lost };
};

test('the wait for a fresh login settles however the account ends up', async () => {
  const ready = fakeBackend();
  const waitReady = waitForAccount(ready.backend, '@a:b');
  ready.set('@a:b', 'restoring');
  ready.set('@a:b', 'ready');
  await waitReady;
  assert.equal(ready.listeners.size, 0, 'stops listening');
  assert.equal(ready.lost.size, 0);

  const failed = fakeBackend();
  const waitFailed = waitForAccount(failed.backend, '@a:b');
  failed.set('@a:b', 'failed');
  await waitFailed;

  const removed = fakeBackend();
  const waitRemoved = waitForAccount(removed.backend, '@a:b');
  removed.set('@a:b', 'restoring');
  removed.set('@a:b');
  await assert.rejects(waitRemoved, /removed/);

  const lost = fakeBackend();
  const waitLost = waitForAccount(lost.backend, '@a:b');
  lost.lose();
  await assert.rejects(waitLost, /gone/);
});
