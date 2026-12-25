import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIAGNOSTICS_RING_SIZE,
  diagnostics,
  diagnosticsReport,
  keepDiagnostics,
  mediaFailureCause,
  mediaFailureLasting,
  pseudonym,
  resetDiagnostics,
  stallsReport,
  watchSyncDiagnostics,
} from './diagnostics';
import { NotAPictureError } from './media/receivedMedia';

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

test("a sync's stalls are reported under the account's pseudonym", () => {
  const stall = {
    at: Date.UTC(2026, 0, 2, 3, 4, 5),
    lasted: 61_000,
    sync: 'rooms' as const,
    doing: 'waiting' as const,
    failed: 2,
    failure: 'noAnswer' as const,
  };
  const report = stallsReport([
    { account: ACCOUNT, stalls: [stall] },
    { account: '@writer:example.org', stalls: [] },
  ]);
  assert.deepEqual(report, [
    { ...stall, at: '2026-01-02T03:04:05.000Z', account: pseudonym(ACCOUNT) },
  ]);
});

test('the ring keeps the latest entries only', () => {
  resetDiagnostics();
  for (let i = 0; i < DIAGNOSTICS_RING_SIZE + 50; i += 1) diagnostics.note('tick', { i });
  const report = diagnosticsReport();
  assert.equal(report.entries.length, DIAGNOSTICS_RING_SIZE);
  assert.equal(report.entries[report.entries.length - 1].i, DIAGNOSTICS_RING_SIZE + 49);
  assert.equal(report.counters.tick, DIAGNOSTICS_RING_SIZE + 50);
});

test('pushes Android lowered are counted, with when they came and nothing else', () => {
  resetDiagnostics();
  const text = JSON.stringify(diagnosticsReport({ count: 12, times: [0, 60_000] }));
  assert.deepEqual(JSON.parse(text).downgradedPushes, {
    count: 12,
    times: ['1970-01-01T00:00:00.000Z', '1970-01-01T00:01:00.000Z'],
  });
  // Outside the Android app there is no such record.
  assert.equal('downgradedPushes' in JSON.parse(JSON.stringify(diagnosticsReport())), false);
});

test('media failures are told apart by cause', () => {
  assert.equal(mediaFailureCause(new Error('Media download failed: 503')), 'http-5xx');
  assert.equal(mediaFailureCause(new Error('Media download failed: 404')), 'http-404');
  assert.equal(mediaFailureCause(new Error('Media download failed: 429')), 'http-429');
  assert.equal(mediaFailureCause(new TypeError('Failed to fetch')), 'network');
  assert.equal(mediaFailureCause(new Error('Image decode timed out')), 'undecodable');
  assert.equal(mediaFailureCause(new NotAPictureError()), 'not-a-picture');
  assert.equal(mediaFailureLasting('not-a-picture'), true);
});

test('a read is kept with its answer, and a room still unread after it is told of', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  resetDiagnostics();
  const count = {
    dot: true,
    messages: 2,
    notifications: 1,
    provisional: false,
    markedUnread: false,
  };
  const room = '!room:example.org';
  await diagnostics.read('seen', room, 'message', () => count, Promise.resolve());
  t.mock.timers.tick(3000);
  const refused = Object.assign(new Error('@writer:example.org said no'), {
    code: 'matrix',
    matrix: { status: 403, errcode: 'M_FORBIDDEN' },
  });
  await diagnostics.read('asked', room, undefined, () => count, Promise.reject(refused));
  diagnostics.readHeld(room, 'no-focus', 'message');
  const report = diagnosticsReport();
  assert.deepEqual(
    report.entries.map(({ kind, by, answer, why }) => [kind, by ?? why, answer]),
    [
      ['read', 'seen', 'ok'],
      ['read-still-unread', 'seen', undefined],
      ['read', 'asked', 'matrix 403 M_FORBIDDEN'],
      ['read-held', 'no-focus', undefined],
    ]
  );
  assert.equal(report.entries[1].messages, 2);
  assert.equal(new Set(report.entries.map((entry) => entry.room)).size, 1);
  assert.equal(JSON.stringify(report).includes('example.org'), false, 'no ID and no message');
});

/** A tab's storage, and a reload of its page: the next one starts with nothing but that. */
const tab = () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  let keep = keepDiagnostics(storage);
  return {
    storage,
    reload: () => {
      keep();
      resetDiagnostics();
      keep = keepDiagnostics(storage);
    },
  };
};

test('what was noted before a reload is in the report, apart from what came after', () => {
  resetDiagnostics();
  const { reload } = tab();
  diagnostics.note('stream-silent', { stream: 'timeline', waitedMs: 45_000 });
  reload();
  diagnostics.note('online');
  const report = diagnosticsReport();
  assert.deepEqual(
    report.entries.map((entry) => entry.kind),
    ['online']
  );
  assert.equal(report.beforeReload.length, 1);
  const [before] = report.beforeReload;
  assert.equal(before.entries[0].stream, 'timeline');
  assert.equal(before.counters['stream-silent'], 1);
  reload();
  assert.deepEqual(
    diagnosticsReport().beforeReload.map((page) => page.entries.map((entry) => entry.kind)),
    [['stream-silent'], ['online']]
  );
  resetDiagnostics();
});

test('what is kept over reloads stays bounded, the latest first to stay', () => {
  resetDiagnostics();
  const { reload } = tab();
  for (let page = 0; page < 6; page += 1) {
    for (let at = 0; at < 150; at += 1) diagnostics.note(`page-${page}`, { at });
    reload();
  }
  const { beforeReload } = diagnosticsReport();
  assert.deepEqual(
    beforeReload.map((page) => [page.entries[0].kind, page.entries.length]),
    [
      ['page-3', DIAGNOSTICS_RING_SIZE - 300],
      ['page-4', 150],
      ['page-5', 150],
    ]
  );
  assert.equal(beforeReload[0].entries[DIAGNOSTICS_RING_SIZE - 301].at, 149);
  resetDiagnostics();
});

test('a storage that holds something else, or refuses, takes nothing away', () => {
  resetDiagnostics();
  ['{"a":1}', 'not JSON', '[null,{"entries":5}]'].forEach((held) => {
    const keep = keepDiagnostics({
      getItem: () => held,
      setItem: () => {
        throw new Error('full');
      },
    });
    diagnostics.note('online');
    keep();
    assert.deepEqual(diagnosticsReport().beforeReload, []);
  });
  assert.equal(diagnosticsReport().entries.length, 3);
  resetDiagnostics();
});

test('a log-out forgets what errors said, also what is kept for the next page', () => {
  resetDiagnostics();
  let stored = JSON.stringify([
    { entries: [{ t: 1, kind: 'stream-take-in-threw', stream: 'room', said: 'an earlier text' }] },
  ]);
  keepDiagnostics({
    getItem: () => stored,
    setItem: (_, value) => {
      stored = value;
    },
  });
  let accounts = [{ account: '@one:example.org', sync: 'running' }];
  let changed = () => undefined as void;
  const stop = watchSyncDiagnostics(
    () => accounts,
    (listener) => {
      changed = listener;
      return () => undefined;
    }
  );
  diagnostics.note('stream-take-in-threw', { stream: 'room', said: 'a text' });
  changed();
  assert.match(JSON.stringify(diagnosticsReport().beforeReload), /an earlier text/);
  assert.match(JSON.stringify(diagnosticsReport().entries), /a text/);
  accounts = [];
  changed();
  assert.doesNotMatch(JSON.stringify(diagnosticsReport()), /text/);
  assert.doesNotMatch(stored, /text/);
  assert.match(stored, /stream-take-in-threw/);
  stop();
  resetDiagnostics();
});
