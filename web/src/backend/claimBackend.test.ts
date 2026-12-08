import test from 'node:test';
import assert from 'node:assert/strict';
import { claimBackend } from './webTransport';

// This file's process has no shared workers, as some browsers do not.
const setLocks = (locks: unknown) =>
  Object.defineProperty(globalThis.navigator, 'locks', { value: locks, configurable: true });

test('without shared workers or Web Locks, no tab may run the backend', async () => {
  assert.equal(typeof SharedWorker, 'undefined');
  setLocks(undefined);
  // Nothing could keep a second tab from running the same accounts.
  assert.equal(await claimBackend(), 'unsupported');
  assert.equal(await claimBackend(), 'unsupported');
});

test('without shared workers, one tab at a time runs the backend', async () => {
  const held = new Set<string>();
  setLocks({
    request: (
      name: string,
      _options: { ifAvailable: boolean },
      run: (lock: object | null) => unknown
    ) => {
      if (held.has(name)) return Promise.resolve(run(null));
      held.add(name);
      return Promise.resolve(run({ name }));
    },
  });
  // Another tab holds it.
  held.add('dirac-backend-owner');
  assert.equal(await claimBackend(), 'taken');
  // Once it is gone, this tab takes it, and keeps it.
  held.clear();
  assert.equal(await claimBackend(), 'mine');
  assert.equal(await claimBackend(), 'mine');
  setLocks(undefined);
});
