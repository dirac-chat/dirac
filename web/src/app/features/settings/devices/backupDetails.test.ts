import assert from 'node:assert/strict';
import test from 'node:test';
import { backupDetails } from './backupDetails';

const info = { version: '3', count: 42, keyMatches: true, trusted: true, setupUnfinished: false };

test('the backup read for this opening is shown', () => {
  assert.deepEqual(backupDetails(info, true, undefined), ['Version: 3', 'Keys: 42']);
});

test('an earlier read is not shown while a new one is under way', () => {
  assert.deepEqual(backupDetails(info, false, undefined), ['Reading the backup from the server…']);
  assert.deepEqual(backupDetails(undefined, false, undefined), [
    'Reading the backup from the server…',
  ]);
});

test('a failed read says so instead of an earlier one', () => {
  assert.deepEqual(backupDetails(info, false, 'offline'), ['Could not read the backup: offline']);
});
