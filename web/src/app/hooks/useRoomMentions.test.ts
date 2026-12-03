import test from 'node:test';
import assert from 'node:assert/strict';
import type { EventItem } from '../../backend/protocol.gen';
import {
  LiveScanCacheEntry,
  forgetMentionScans,
  keepScan,
  liveCacheKey,
  liveScanCache,
  mergeMentionPage,
} from './useRoomMentions';

const mention = (eventId: string, ts: number, text = 'hello'): EventItem =>
  ({
    id: eventId,
    eventId,
    ts,
    sender: '@alex:example.org',
    body: { text },
  } as unknown as EventItem);

const ids = (list: EventItem[]) => list.map((m) => m.eventId);

const emptyScan = (): LiveScanCacheEntry => ({
  mentions: [],
  scanned: 0,
  tailToken: undefined,
  topEventId: undefined,
  healToken: undefined,
  pendingTopEventId: undefined,
  decryptionFailures: 0,
  oldestScannedTs: undefined,
  gone: new Set(),
});

test('a page merges in newest first, an edited message replacing its old form', () => {
  const gone = new Set<string>();
  const first = mergeMentionPage(
    [],
    gone,
    { mentions: [mention('$a', 1), mention('$b', 2)], gone: [] },
    false
  );
  assert.deepEqual(ids(first), ['$b', '$a']);
  const edited = mention('$a', 1, 'hello again');
  const next = mergeMentionPage(first, gone, { mentions: [edited], gone: [] }, false);
  assert.deepEqual(ids(next), ['$b', '$a']);
  assert.equal(next[1], edited);
});

test('a message a newer page has as gone leaves, and an older page does not bring it back', () => {
  const gone = new Set<string>();
  const found = mergeMentionPage(
    [],
    gone,
    { mentions: [mention('$a', 1), mention('$b', 2)], gone: [] },
    false
  );
  const after = mergeMentionPage(
    found,
    gone,
    { mentions: [mention('$c', 3)], gone: ['$a'] },
    false
  );
  assert.deepEqual(ids(after), ['$c', '$b']);
  const older = mergeMentionPage(
    after,
    gone,
    { mentions: [mention('$a', 1), mention('$z', 0)], gone: [] },
    true
  );
  assert.deepEqual(ids(older), ['$c', '$b', '$z']);
});

test('a message edited back to mention the user comes back from a newer page', () => {
  const gone = new Set(['$a']);
  const back = mergeMentionPage(
    [],
    gone,
    { mentions: [mention('$a', 1, 'hi again')], gone: [] },
    false
  );
  assert.deepEqual(ids(back), ['$a']);
  assert.equal(gone.has('$a'), false);
});

test('the scans of the least recently opened rooms are let go past 32 rooms', () => {
  liveScanCache.clear();
  const key = (n: number) => liveCacheKey('@me:example.org', `!room${n}:example.org`, false);
  for (let n = 0; n < 32; n += 1) keepScan(key(n), emptyScan());
  keepScan(key(0), liveScanCache.get(key(0)) ?? emptyScan());
  keepScan(key(32), emptyScan());
  assert.equal(liveScanCache.size, 32);
  assert.ok(liveScanCache.has(key(0)));
  assert.ok(!liveScanCache.has(key(1)));
});

test('signing an account out forgets its scans and keeps the others', () => {
  liveScanCache.clear();
  keepScan(liveCacheKey('@me:example.org', '!a:example.org', false), emptyScan());
  keepScan(liveCacheKey('@me:example.org', '!a:example.org', true), emptyScan());
  keepScan(liveCacheKey('@other:example.org', '!a:example.org', false), emptyScan());
  forgetMentionScans('@me:example.org');
  assert.deepEqual(Array.from(liveScanCache.keys()), [
    liveCacheKey('@other:example.org', '!a:example.org', false),
  ]);
});
