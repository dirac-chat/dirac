import assert from 'node:assert/strict';
import test from 'node:test';
import { restoreReport } from './restoreReport';

test('the keys restored are only those that could be read', () => {
  const report = restoreReport({ total: 10, imported: 6, skipped: 1, failed: 3 });
  assert.equal(
    report.restored,
    'Restored 7 keys of the 10 in the backup: 6 new, 1 already on this device.'
  );
  assert.equal(report.failed, '3 keys could not be read.');
});

test('a restore without failures says nothing of them', () => {
  const report = restoreReport({ total: 1, imported: 1, skipped: 0, failed: 0 });
  assert.equal(
    report.restored,
    'Restored 1 key of the 1 in the backup: 1 new, 0 already on this device.'
  );
  assert.equal(report.failed, undefined);
});
