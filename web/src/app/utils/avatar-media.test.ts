import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readAvatarMedia,
  writeAvatarMedia,
  clearAvatarMediaStore,
  AVATAR_ENTRY_BYTES,
  removeAvatarMedia,
} from './avatar-media-store';
import { avatarMxc, avatarSize, avatarSource } from './media/avatarSource';
import {
  buildMediaCacheKey,
  clearMediaCache,
  getCachedMedia,
  getMediaCacheStats,
  loadCachedMedia,
} from './media-cache';
import {
  avatarClientScope,
  avatarGeneration,
  avatarSessionActive,
  invalidateAvatarSession,
} from './media/avatarSession';

test('avatar variants normalize legacy/authenticated URLs and measured DPR sizes', () => {
  const mx: any = { getHomeserverUrl: () => 'https://matrix.test' };
  assert.equal(
    avatarMxc(
      mx,
      'https://matrix.test/_matrix/client/v1/media/thumbnail/server/id?width=100&_cinny_avatar_retry=1'
    ),
    'mxc://server/id'
  );
  assert.equal(
    avatarMxc(mx, 'https://matrix.test/_matrix/media/v3/download/server/id/file.png'),
    'mxc://server/id'
  );
  assert.equal(
    avatarMxc(mx, 'https://attacker.test/_matrix/client/v1/media/download/server/id'),
    undefined
  );
  assert.equal(avatarMxc(mx, 'blob:https://matrix.test/id'), undefined);
  assert.deepEqual(
    [avatarSize(32, 1), avatarSize(48, 2), avatarSize(100, 2), avatarSize(128, 3)],
    [64, 128, 256, 256]
  );
  assert.throws(
    () =>
      avatarSource(
        { ...mx, mxcUrlToHttp: () => 'https://attacker.test/private' },
        'mxc://a/b',
        64,
        true,
        true
      ),
    /Untrusted/
  );
});

test('memory pools isolate avatar budgets and include avatar cross-pool reads', async () => {
  clearMediaCache();
  const blob = new Blob(['avatar']);
  const key = buildMediaCacheKey({ url: 'same', scope: 'account-a' });
  await loadCachedMedia('avatar', key, async () => blob);
  assert.equal(getCachedMedia('full', key), blob);
  assert.equal(
    getCachedMedia('avatar', buildMediaCacheKey({ url: 'same', scope: 'account-b' })),
    undefined
  );
  await loadCachedMedia('full', 'photo', async () => new Blob(['photo']));
  assert.equal(getMediaCacheStats('avatar').entries, 1);
  clearMediaCache();
  assert.equal(getMediaCacheStats('avatar').entries, 0);
});

test('persistent previews round-trip, reject oversize and reject writes begun before clear', async () => {
  await clearAvatarMediaStore();
  const { epoch } = await readAvatarMedia('a');
  await writeAvatarMedia('a', new Blob(['old']), epoch);
  assert.equal(await (await readAvatarMedia('a')).blob?.text(), 'old');
  await writeAvatarMedia('oversize', new Blob([new Uint8Array(AVATAR_ENTRY_BYTES + 1)]), epoch);
  assert.equal((await readAvatarMedia('oversize')).blob, undefined);
  await clearAvatarMediaStore();
  await writeAvatarMedia('late', new Blob(['stale']), epoch);
  assert.equal((await readAvatarMedia('a')).blob, undefined);
  assert.equal((await readAvatarMedia('late')).blob, undefined);
  const current = await readAvatarMedia('new');
  await writeAvatarMedia('new', new Blob(['fresh']), current.epoch);
  await removeAvatarMedia('new');
  assert.equal((await readAvatarMedia('new')).blob, undefined);
});

test('concurrent persistent writes honor one total budget across transactions', async () => {
  await clearAvatarMediaStore();
  const { epoch } = await readAvatarMedia('start');
  const blob = new Blob([new Uint8Array(AVATAR_ENTRY_BYTES)]);
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => writeAvatarMedia(`budget-${i}`, blob, epoch))
  );
  const entries = await Promise.all(
    Array.from({ length: 20 }, (_, i) => readAvatarMedia(`budget-${i}`))
  );
  assert.equal(entries.filter((entry) => entry.blob).length, 16);
  assert.equal(entries[0].blob, undefined);
  assert.ok(entries[19].blob);
});

test('client identity and clear generation reject old callers', () => {
  const a: any = { getHomeserverUrl: () => 'https://matrix.test', getUserId: () => '@a:test' };
  const b: any = { ...a };
  assert.notEqual(avatarClientScope(a), avatarClientScope(b));
  const before = avatarGeneration();
  invalidateAvatarSession(a);
  assert.equal(avatarSessionActive(a, before), false);
  assert.equal(avatarSessionActive(a, avatarGeneration()), false);
  assert.equal(avatarSessionActive(b, avatarGeneration()), true);
});
