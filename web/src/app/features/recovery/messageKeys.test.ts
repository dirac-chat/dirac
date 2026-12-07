import assert from 'node:assert/strict';
import test from 'node:test';
import { messageKeysStatus } from './messageKeys';

const waiting = { verified: true, recovery: 'incomplete' } as const;
const recovered = { verified: true, recovery: 'enabled' } as const;
const enabled = { state: 'enabled', restoreFailed: false } as const;

test('verification can finish before the account secrets reach this device', () => {
  assert.equal(messageKeysStatus(undefined, enabled), undefined);
  assert.equal(messageKeysStatus({ ...waiting, verified: false }, enabled), undefined);
  assert.equal(messageKeysStatus(waiting, undefined), 'waiting');
  assert.equal(messageKeysStatus(waiting, undefined, true), 'stalled');
});

test('backup restore has its own status during download, import, and failure', () => {
  const downloading = { ...enabled, restore: { done: 0, total: 0 } };
  const importing = { ...enabled, restore: { done: 10, total: 100 } };
  assert.equal(messageKeysStatus(recovered, downloading), 'loading');
  assert.equal(messageKeysStatus(recovered, importing), 'loading');
  assert.equal(messageKeysStatus(recovered, importing, true), 'stalled');
  assert.equal(messageKeysStatus(recovered, { ...enabled, restoreFailed: true }), 'failed');
  assert.equal(messageKeysStatus(recovered, enabled), undefined);
});
