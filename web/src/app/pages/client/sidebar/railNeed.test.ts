import assert from 'node:assert/strict';
import test from 'node:test';
import type { KeyBackup, KeyBackupState, Session } from '../../../../backend/protocol.gen';
import { messageKeysStatus } from '../../../features/recovery/messageKeys';
import { recoveryNeed } from '../../../features/recovery/recoveryNeed';
import { railNeed } from './railNeed';

const shield = (
  session: Pick<Session, 'verified' | 'recovery'> & Partial<Session>,
  backup: Partial<KeyBackup>,
  stalled = false
) =>
  railNeed(
    recoveryNeed(session),
    messageKeysStatus(
      session,
      { state: 'enabled', restoreFailed: false, backupAvailable: true, ...backup },
      stalled
    ),
    true
  );

test('message keys that load, are checked or fetched again never show the shield', () => {
  const states: KeyBackupState[] = [
    'unknown',
    'creating',
    'enabling',
    'resuming',
    'enabled',
    'downloading',
    'disabling',
  ];
  for (const state of states)
    for (const restore of [undefined, { done: 0, total: 0 }, { done: 10, total: 9000 }])
      for (const restored of [false, true])
        for (const recovering of [false, true])
          for (const recovery of ['enabled', 'incomplete'] as const)
            assert.equal(
              shield({ verified: true, recovery }, { state, restore, restored, recovering }),
              undefined,
              JSON.stringify({ state, restore, restored, recovering, recovery })
            );
});

test('a verification that is not known, or could not be checked, shows no shield', () => {
  assert.equal(shield({ verified: undefined, recovery: 'enabled' }, {}), undefined);
  assert.equal(
    shield({ verified: false, recovery: 'enabled', verificationError: true }, {}),
    undefined
  );
});

test('what needs the user shows the shield', () => {
  const verified = { verified: true, recovery: 'incomplete' } as const;
  assert.equal(shield({ verified: false, recovery: 'enabled' }, { restored: true }), 'verify');
  assert.equal(shield(verified, { state: 'unknown' }, true), 'keys');
  assert.equal(shield(verified, { restoreFailed: true }), 'keys');
  assert.equal(shield({ verified: true, recovery: 'disabled' }, {}), 'setup');
  assert.equal(railNeed('unverified', undefined, false), undefined);
  assert.equal(railNeed('unverified', undefined, true), 'unverified');
  assert.equal(railNeed(undefined, 'failed', true, true), undefined);
});
