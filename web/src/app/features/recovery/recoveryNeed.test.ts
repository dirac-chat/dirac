import assert from 'node:assert/strict';
import test from 'node:test';
import { recoveryNeed } from './recoveryNeed';

test('nothing is asked before the state of recovery is known', () => {
  assert.equal(recoveryNeed(undefined), undefined);
  assert.equal(recoveryNeed({ recovery: 'unknown', verified: false }), undefined);
});

test('a device that has not opened the recovery of its account is asked for the key', () => {
  assert.equal(recoveryNeed({ recovery: 'incomplete', verified: false }), 'verify');
  // Verified by another device, the secrets may still be missing.
  assert.equal(recoveryNeed({ recovery: 'incomplete', verified: true }), 'verify');
});

test('an account without recovery is offered to set it up from a verified device', () => {
  assert.equal(recoveryNeed({ recovery: 'disabled', verified: true }), 'setup');
  assert.equal(recoveryNeed({ recovery: 'disabled', verified: false }), 'unverified');
});

test('nothing is asked once recovery is on', () => {
  assert.equal(recoveryNeed({ recovery: 'enabled', verified: true }), undefined);
});
