import test from 'node:test';
import assert from 'node:assert/strict';
import {
  forgetMentionScans,
  keepScan,
  liveCacheKey,
  liveScanCache,
  scanForName,
} from './useRoomMentions';
import { emptyScan } from './mentionScan';

test('the scans of the least recently opened rooms are let go past 32 rooms', () => {
  liveScanCache.clear();
  const key = (n: number) =>
    liveCacheKey('@me:example.org', undefined, `!room${n}:example.org`, false);
  for (let n = 0; n < 32; n += 1) keepScan(key(n), emptyScan());
  keepScan(key(0), liveScanCache.get(key(0)) ?? emptyScan());
  keepScan(key(32), emptyScan());
  assert.equal(liveScanCache.size, 32);
  assert.ok(liveScanCache.has(key(0)));
  assert.ok(!liveScanCache.has(key(1)));
});

test('signing an account out forgets its scans and keeps the others', () => {
  liveScanCache.clear();
  keepScan(liveCacheKey('@me:example.org', undefined, '!a:example.org', false), emptyScan());
  keepScan(liveCacheKey('@me:example.org', undefined, '!a:example.org', true), emptyScan());
  keepScan(liveCacheKey('@other:example.org', undefined, '!a:example.org', false), emptyScan());
  forgetMentionScans('@me:example.org');
  assert.deepEqual(Array.from(liveScanCache.keys()), [
    liveCacheKey('@other:example.org', undefined, '!a:example.org', false),
  ]);
});

test('a scan kept for a former room name is not taken up again', () => {
  const kept = { ...emptyScan(), names: ['ChannelAlias', 'me'] };
  assert.equal(scanForName(kept, true, 'ChannelAlias'), kept);
  assert.equal(scanForName(kept, true, 'RenamedAlias'), undefined);
  // Without names, or before the name is known, nothing tells it apart.
  assert.equal(scanForName(kept, false, 'RenamedAlias'), kept);
  assert.equal(scanForName(kept, true, undefined), kept);
  assert.equal(scanForName({ ...emptyScan() }, true, 'RenamedAlias')?.names, undefined);
  assert.equal(scanForName(undefined, true, 'ChannelAlias'), undefined);
});
