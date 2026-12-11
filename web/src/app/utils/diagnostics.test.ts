import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIAGNOSTICS_RING_SIZE,
  diagnostics,
  diagnosticsReport,
  mediaFailureCause,
  pseudonym,
  resetDiagnostics,
  watchSyncDiagnostics,
} from './diagnostics';

const ACCOUNT = '@reader:example.org';

test('IDs are kept as pseudonyms: the same within the tab, and not the ID', () => {
  resetDiagnostics();
  assert.equal(pseudonym(ACCOUNT), pseudonym(ACCOUNT));
  assert.notEqual(pseudonym(ACCOUNT), pseudonym('@writer:example.org'));
  let accounts = [{ account: ACCOUNT, sync: 'running' }];
  let changed = () => undefined as void;
  const stop = watchSyncDiagnostics(
    () => accounts,
    (listener) => {
      changed = listener;
      return () => undefined;
    }
  );
  accounts = [{ account: ACCOUNT, sync: 'offline' }];
  changed();
  changed();
  stop();
  diagnostics.mediaFailed('image', 'http-5xx');
  diagnostics.imageBroken('image', 'undecodable');
  const text = JSON.stringify(diagnosticsReport());
  assert.equal(text.includes('reader'), false, 'no user ID in the clear');
  assert.equal(text.includes('example.org'), false, 'no server name in the clear');
  const report = diagnosticsReport();
  assert.deepEqual(
    report.entries.filter((entry) => entry.kind === 'sync').map((entry) => entry.sync),
    ['running', 'offline']
  );
  assert.equal(report.media.image.failed['http-5xx'], 1);
  assert.equal(report.media.image.broken.undecodable, 1);
});

test('the ring keeps the latest entries only', () => {
  resetDiagnostics();
  for (let i = 0; i < DIAGNOSTICS_RING_SIZE + 50; i += 1) diagnostics.note('tick', { i });
  const report = diagnosticsReport();
  assert.equal(report.entries.length, DIAGNOSTICS_RING_SIZE);
  assert.equal(report.entries[report.entries.length - 1].i, DIAGNOSTICS_RING_SIZE + 49);
  assert.equal(report.counters.tick, DIAGNOSTICS_RING_SIZE + 50);
});

test('media failures are told apart by cause', () => {
  assert.equal(mediaFailureCause(new Error('Media download failed: 503')), 'http-5xx');
  assert.equal(mediaFailureCause(new Error('Media download failed: 404')), 'http-404');
  assert.equal(mediaFailureCause(new Error('Media download failed: 429')), 'http-429');
  assert.equal(mediaFailureCause(new TypeError('Failed to fetch')), 'network');
  assert.equal(mediaFailureCause(new Error('Image decode timed out')), 'undecodable');
});
