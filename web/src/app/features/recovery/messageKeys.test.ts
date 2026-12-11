import assert from 'node:assert/strict';
import test from 'node:test';
import { messageKeysStatus } from './messageKeys';

const waiting = { verified: true, recovery: 'incomplete' } as const;
const recovered = { verified: true, recovery: 'enabled' } as const;
const enabled = { state: 'enabled', restoreFailed: false } as const;

test('verification can finish before the account secrets reach this device', () => {
  assert.equal(messageKeysStatus(undefined, enabled), undefined);
  assert.equal(messageKeysStatus({ ...waiting, verified: false }, enabled), undefined);
  const available = { ...enabled, state: 'unknown', backupAvailable: true } as const;
  assert.equal(messageKeysStatus(waiting, available), 'waiting');
  assert.equal(messageKeysStatus(waiting, available, true), 'stalled');
  assert.equal(messageKeysStatus(waiting, undefined, true), undefined);
  assert.equal(
    messageKeysStatus(waiting, { ...available, backupAvailable: false }, true),
    undefined
  );
  assert.equal(messageKeysStatus(waiting, available, true, true), undefined);
  assert.equal(
    messageKeysStatus(recovered, { ...enabled, recoveryError: 'Could not open recovery' }),
    'failed'
  );
});

test('backup restore has its own status during download, import, and failure', () => {
  const downloading = { ...enabled, restore: { done: 0, total: 0 } };
  const importing = { ...enabled, restore: { done: 10, total: 100 } };
  assert.equal(messageKeysStatus(recovered, downloading), 'loading');
  assert.equal(messageKeysStatus(recovered, importing), 'loading');
  assert.equal(messageKeysStatus(recovered, importing, true), 'loading');
  assert.equal(messageKeysStatus(recovered, { ...enabled, restoreFailed: true }), 'failed');
  assert.equal(messageKeysStatus(recovered, enabled), undefined);
});

test('message keys once restored never show as loading or waiting again', () => {
  const restored = { ...enabled, backupAvailable: true, restored: true } as const;
  for (const session of [recovered, waiting])
    for (const state of ['unknown', 'enabling', 'resuming', 'downloading', 'enabled'] as const)
      for (const restore of [undefined, { done: 0, total: 0 }, { done: 3, total: 9 }])
        assert.equal(messageKeysStatus(session, { ...restored, state, restore }), undefined);
  assert.equal(messageKeysStatus(recovered, { ...restored, restoreFailed: true }), undefined);
  // A new backup whose key did not come needs the user again.
  assert.equal(messageKeysStatus(waiting, { ...restored, state: 'unknown' }, true), 'stalled');
  assert.equal(messageKeysStatus(waiting, { ...restored, state: 'enabled' }, true), undefined);
});

test('a Recovery Key being opened is waited for, however long it takes', () => {
  const opening = {
    ...enabled,
    state: 'unknown',
    backupAvailable: true,
    recovering: true,
  } as const;
  assert.equal(messageKeysStatus(waiting, opening, true), 'waiting');
});

const failedRecovery = {
  ...enabled,
  backupAvailable: true,
  recoveryError: 'The backup secret could not be opened',
};

test('deleting the backup hides an earlier Recovery Key error', () => {
  assert.equal(messageKeysStatus(waiting, failedRecovery), 'failed');
  assert.equal(
    messageKeysStatus(waiting, { ...failedRecovery, backupAvailable: false }, true),
    undefined
  );
});

test('turning off the backup hides an earlier Recovery Key error', () => {
  assert.equal(messageKeysStatus(waiting, failedRecovery), 'failed');
  assert.equal(messageKeysStatus(waiting, failedRecovery, true, true), undefined);
});
