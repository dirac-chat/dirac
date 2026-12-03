import assert from 'node:assert/strict';
import test from 'node:test';
import { backupChoice, backupTurnedOff } from './backupChoice';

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

test('nothing is said of the backup while its settings are read', () => {
  assert.equal(backupChoice(undefined, undefined), undefined);
  assert.equal(backupChoice(undefined, null), undefined);
  assert.equal(backupChoice(null, undefined), undefined);
  assert.equal(backupChoice({}, undefined), undefined);
  // The stable setting decides as soon as it is read.
  assert.equal(backupChoice({ enabled: false }, undefined), true);
  assert.equal(backupChoice({ enabled: true }, undefined), false);
  // Read, and saying nothing: the backup is on.
  assert.equal(backupChoice(null, null), false);
  assert.equal(backupChoice(null, { disabled: true }), true);
});
