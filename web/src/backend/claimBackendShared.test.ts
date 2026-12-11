import test from 'node:test';
import assert from 'node:assert/strict';
import { claimBackend } from './webTransport';

// This file's process has shared workers but no Web Locks: a browser older
// than the ones the build is made for.
Object.defineProperty(globalThis, 'SharedWorker', {
  value: class {},
  configurable: true,
});
Object.defineProperty(globalThis.navigator, 'locks', { value: undefined, configurable: true });

test('with shared workers but no Web Locks, no tab may run the backend', async () => {
  // Nothing would keep an older build's worker and a newer one's from
  // running the same account at once, each writing to its stores.
  assert.equal(await claimBackend(), 'unsupported');
});
