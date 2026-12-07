import assert from 'node:assert/strict';
import test from 'node:test';
import { recoveryNeed, unverifiedOtherDevices } from './recoveryNeed';

test('nothing is asked before the state of recovery is known', () => {
  assert.equal(recoveryNeed(undefined), undefined);
  assert.equal(recoveryNeed({ recovery: 'unknown', verified: false }), undefined);
  assert.equal(recoveryNeed({ recovery: 'enabled' }), undefined);
});

test('a device that has not opened the recovery of its account is asked for the key', () => {
  assert.equal(recoveryNeed({ recovery: 'incomplete', verified: false }), 'verify');
  assert.equal(recoveryNeed({ recovery: 'incomplete', verified: true }), undefined);
});

test('an account without recovery is offered to set it up from a verified device', () => {
  assert.equal(recoveryNeed({ recovery: 'disabled', verified: true }), 'setup');
  assert.equal(recoveryNeed({ recovery: 'disabled', verified: false }), 'unverified');
});

test('a damaged identity asks for a reset ahead of anything else', () => {
  for (const recovery of ['unknown', 'incomplete', 'disabled', 'enabled'] as const) {
    assert.equal(recoveryNeed({ recovery, verified: false, identityDamaged: true }), 'damaged');
  }
  assert.equal(
    recoveryNeed({ recovery: 'incomplete', verified: false, identityDamaged: false }),
    'verify'
  );
});

test('nothing is asked once recovery is on', () => {
  assert.equal(recoveryNeed({ recovery: 'enabled', verified: true }), undefined);
});

test('the other devices that can be verified and are not are counted', () => {
  const device = (current: boolean, hasKeys: boolean, verified: boolean) => ({
    current,
    hasKeys,
    verified,
  });
  assert.equal(unverifiedOtherDevices([]), 0);
  assert.equal(
    unverifiedOtherDevices([
      // This device, which the sidebar asks about on its own.
      device(true, true, false),
      device(false, true, false),
      device(false, true, false),
      device(false, true, true),
      { current: false, hasKeys: true },
      // No keys: nothing to verify.
      device(false, false, false),
    ]),
    2
  );
});
