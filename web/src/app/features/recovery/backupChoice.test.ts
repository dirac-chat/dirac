import assert from 'node:assert/strict';
import test from 'node:test';
import { backupTurnedOff } from './backupChoice';

test('the key backup is off only when the user turned it off', () => {
  assert.equal(backupTurnedOff(undefined, undefined), false);
  assert.equal(backupTurnedOff(null, null), false);
  assert.equal(backupTurnedOff({}, {}), false);
  assert.equal(backupTurnedOff({ enabled: false }, undefined), true);
  assert.equal(backupTurnedOff({ enabled: true }, undefined), false);
});

test('the stable setting decides over the unstable one', () => {
  assert.equal(backupTurnedOff({ enabled: true }, { disabled: true }), false);
  assert.equal(backupTurnedOff({ enabled: false }, { disabled: false }), true);
});

test('the unstable setting counts when the stable one says nothing', () => {
  assert.equal(backupTurnedOff(undefined, { disabled: true }), true);
  assert.equal(backupTurnedOff({}, { disabled: false }), false);
  assert.equal(backupTurnedOff({ enabled: 'no' }, { disabled: 'yes' }), false);
});
