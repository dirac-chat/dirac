import assert from 'node:assert/strict';
import test from 'node:test';
import { ImageUsage } from '../../plugins/custom-emoji/types';
import { PackImageReader } from '../../plugins/custom-emoji/PackImageReader';
import {
  acceptPackCandidate,
  gifRepeatsToWebpPlays,
  packMediaTargets,
  preservedFrameDuration,
} from './packMediaPolicy';
import { mergePackChanges, assertPackEventSize } from './mergePackChanges';
import { packIsAnimated, packMediaSources, packSourceSize } from './packMediaSource';
import {
  packVariantKey,
  packVariantOwner,
  registerPackMedia,
  getRegisteredPackMedia,
  clearPackMediaRegistry,
} from './packMediaRegistry';
import { inspectPackMedia } from './inspectPackMedia';
import { MATRIX_IMAGE_ANIMATED_PROPERTY_NAME } from '../../../types/matrix/common';

test('pack targets respect overrides, both usage, and bounded DPR', () => {
  assert.deepEqual(packMediaTargets([ImageUsage.Emoticon]), { original: 256, preview: 128 });
  assert.deepEqual(packMediaTargets([ImageUsage.Sticker]), { original: 512, preview: 320 });
  assert.deepEqual(packMediaTargets(), { original: 512, preview: 128 });
  assert.deepEqual(packMediaTargets([]), packMediaTargets());
  assert.deepEqual(packMediaTargets('avatar'), { original: 256, preview: 256 });
  assert.equal(packSourceSize(32, 4), 64);
  assert.equal(packSourceSize(160, 2), 320);
});
test('candidate must save useful bytes or decoded pixels, never grow', () => {
  assert.equal(acceptPackCandidate(100_000, 89_000, 100, 100), true);
  assert.equal(acceptPackCandidate(100_000, 95_000, 100, 100), false);
  assert.equal(acceptPackCandidate(8_000, 7_000, 100, 100), false);
  assert.equal(acceptPackCandidate(8_000, 7_000, 100, 25), true);
  assert.equal(acceptPackCandidate(8_000, 9_000, 100, 25), false);
});
test('animation loop semantics and timing are explicit', () => {
  assert.equal(gifRepeatsToWebpPlays(), 1);
  assert.equal(gifRepeatsToWebpPlays(0), 0);
  assert.equal(gifRepeatsToWebpPlays(2), 3);
  assert.throws(() => gifRepeatsToWebpPlays(65535));
  assert.equal(preservedFrameDuration(40), 40);
  assert.throws(() => preservedFrameDuration(0));
});
test('source identity, static policy, metadata and size buckets remain distinct', () => {
  const mxc = 'mxc://server/original';
  const info = {
    w: 512,
    h: 512,
    size: 100_000,
    is_animated: true,
    thumbnail_url: 'mxc://server/preview',
    thumbnail_info: { w: 128, h: 128, is_animated: true },
  };
  assert.equal(packMediaSources(mxc, info, 64, true)[0].mxc, info.thumbnail_url);
  assert.equal(packMediaSources(mxc, info, 64, false)[0].size, 64);
  assert.equal(packMediaSources(mxc, undefined, 64, true)[0].size, 64);
  assert.equal(
    packIsAnimated({ is_animated: false, [MATRIX_IMAGE_ANIMATED_PROPERTY_NAME]: true }),
    false
  );
  assert.notEqual(packVariantKey(mxc, 64, true), packVariantKey(mxc, 64, false));
  assert.notEqual(packVariantKey(mxc, 64, true), packVariantKey(mxc, 128, true));
  assert.equal(packVariantOwner(packVariantKey(mxc, 64, true)), mxc);
  assert.equal(packVariantOwner(mxc), mxc);
});
test('pack editing preserves unknown metadata and unrelated concurrent changes', () => {
  const original = {
    url: 'mxc://s/old',
    info: { w: 256, thumbnail_url: 'mxc://s/preview', is_animated: true },
    usage: [ImageUsage.Emoticon],
    body: 'smile',
    vendor: { value: 1 },
  };
  assert.deepEqual(PackImageReader.fromPackImage('smile', original)?.content, original);
  const base = {
    images: { smile: original },
    pack: { display_name: 'Mine', attribution: 'artist' },
    extension: 1,
  };
  const draft = { ...base, images: { smile: { ...original, url: 'mxc://s/new' } } };
  const current = {
    ...base,
    images: { ...base.images, added: { url: 'mxc://s/added' } },
    pack: { ...base.pack, display_name: 'Renamed remotely' },
    extension: 2,
  };
  const merged = mergePackChanges(base, draft, current);
  assert.equal(merged.images?.smile.url, 'mxc://s/new');
  assert.equal(merged.images?.added.url, 'mxc://s/added');
  assert.equal(merged.pack?.display_name, 'Renamed remotely');
  assert.equal(merged.extension, 2);
  assert.throws(
    () =>
      mergePackChanges(base, draft, { ...base, images: { smile: { url: 'mxc://s/conflict' } } }),
    /changed/
  );
  assert.throws(() => mergePackChanges(base, draft, {}), /changed/);
  assert.throws(() => assertPackEventSize({ extension: 'x'.repeat(61 * 1024) }), /too large/);
});
test('header inspection overrides misleading MIME and reads JPEG dimensions safely', () => {
  const jpeg = Uint8Array.from([255, 216, 255, 192, 0, 11, 8, 1, 0, 2, 0, 1, 1, 0x11, 0, 255, 217]);
  const info = inspectPackMedia(jpeg, 'image/png');
  assert.equal(info.mimeType, 'image/jpeg');
  assert.equal(info.width, 512);
  assert.equal(info.height, 256);
  assert.equal(inspectPackMedia(jpeg.slice(0, 8), 'image/jpeg').width, undefined);
});
test('avatar registration does not erase image metadata; logout clears registry', () => {
  registerPackMedia('mxc://s/test', { w: 128, is_animated: true });
  registerPackMedia('mxc://s/test');
  assert.equal(getRegisteredPackMedia('mxc://s/test')?.w, 128);
  clearPackMediaRegistry();
  assert.equal(getRegisteredPackMedia('mxc://s/test'), undefined);
});
