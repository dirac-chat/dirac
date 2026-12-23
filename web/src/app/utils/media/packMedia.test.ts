import assert from 'node:assert/strict';
import test from 'node:test';
import { ImageUsage } from '../../plugins/custom-emoji/types';
import { PackImageReader } from '../../plugins/custom-emoji/PackImageReader';
import {
  acceptPackCandidate,
  displayedGifFrameDuration,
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
import { mergePackMediaInfo } from './mergePackMediaInfo';
import { MATRIX_IMAGE_ANIMATED_PROPERTY_NAME } from '../../../types/matrix/common';
import { packSourceWait } from './loadPackMediaDisplay';
import { PackMediaLoadError } from './packMediaTransfer';
import { InvalidPackMediaError, PackMediaDecodeTimeoutError } from './validatePackMedia';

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
  // Unknown animation: one bounded original request settles picture and
  // animation; the still server thumbnail is only the fallback.
  assert.deepEqual(
    packMediaSources(mxc, undefined, 64, true).map((s) => [s.original, s.size]),
    [
      [true, undefined],
      [false, 64],
    ]
  );
  assert.equal(packMediaSources(mxc, { mimetype: 'image/png' }, 64, true)[0].original, true);
  // Reduced motion, known-still, oversized and pack-authored thumbnails keep the
  // thumbnail first.
  assert.equal(packMediaSources(mxc, undefined, 64, false)[0].size, 64);
  assert.equal(packMediaSources(mxc, { is_animated: false }, 64, true)[0].size, 64);
  assert.equal(packMediaSources(mxc, { size: 3 * 1024 * 1024 }, 64, true)[0].size, 64);
  assert.equal(packMediaSources(mxc, { w: 5000, h: 5000, size: 1000 }, 64, true)[0].size, 64);
  assert.equal(
    packMediaSources(mxc, { thumbnail_url: 'mxc://server/preview' }, 64, true)[0].mxc,
    'mxc://server/preview'
  );
  assert.equal(
    packIsAnimated({ is_animated: false, [MATRIX_IMAGE_ANIMATED_PROPERTY_NAME]: true }),
    false
  );
  assert.notEqual(packVariantKey(mxc, 64, true), packVariantKey(mxc, 64, false));
  assert.notEqual(packVariantKey(mxc, 64, true), packVariantKey(mxc, 128, true));
  assert.equal(packVariantOwner(packVariantKey(mxc, 64, true)), mxc);
  assert.equal(packVariantOwner(mxc), mxc);
});

test('GIF timing preserves browser playback for implicit and short delays', () => {
  [undefined, 0, 10].forEach((delay) => assert.equal(displayedGifFrameDuration(delay), 100));
  [20, 40, 100, 170, 655350].forEach((delay) =>
    assert.equal(displayedGifFrameDuration(delay), delay)
  );
  [-1, NaN, Infinity].forEach((delay) => assert.throws(() => displayedGifFrameDuration(delay)));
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
  assert.throws(() => mergePackChanges(base, draft, {}), /deleted elsewhere/);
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

test('JPEG dimensions honor all EXIF orientations and bound TIFF offsets to the APP1 segment', () => {
  [true, false].forEach((little) => {
    [1, 2, 3, 4, 5, 6, 7, 8].forEach((orientation) => {
      const app1 = new Uint8Array(36);
      app1.set([255, 225, 0, 34, 69, 120, 105, 102, 0, 0]);
      app1.set(little ? [73, 73] : [77, 77], 10);
      const view = new DataView(app1.buffer);
      view.setUint16(12, 42, little);
      view.setUint32(14, 8, little);
      view.setUint16(18, 1, little);
      view.setUint16(20, 0x0112, little);
      view.setUint16(22, 3, little);
      view.setUint32(24, 1, little);
      view.setUint16(28, orientation, little);
      const sof = [255, 192, 0, 11, 8, 0, 60, 0, 120, 1, 1, 0x11, 0];
      const inspect = () =>
        inspectPackMedia(Uint8Array.from([255, 216, ...app1, ...sof, 255, 217]), 'image/jpeg');
      assert.equal(inspect().width, orientation >= 5 ? 60 : 120);
      assert.equal(inspect().height, orientation >= 5 ? 120 : 60);
      // A directory outside its EXIF segment must not borrow bytes from SOF.
      view.setUint32(14, 0xffffffff, little);
      assert.equal(inspect().width, 120);
      view.setUint32(14, 24, little);
      assert.equal(inspect().width, 120);
    });
  });
});

test('optimization keeps extension metadata while replacing media-derived info', () => {
  const existing = {
    w: 1024,
    mimetype: 'image/gif',
    thumbnail_url: 'mxc://s/old-thumb',
    thumbnail_info: { w: 128 },
    'xyz.amorgan.blurhash': 'old',
    'vendor.license': { id: 'CC0' },
  };
  const replacement = { w: 256, h: 256, mimetype: 'image/webp', is_animated: true };
  const replaced = mergePackMediaInfo(existing, replacement, false);
  assert.deepEqual(replaced, { ...replacement, 'vendor.license': { id: 'CC0' } });
  const retained = mergePackMediaInfo(existing, replacement, true);
  assert.equal(retained?.thumbnail_url, existing.thumbnail_url);
  assert.equal(existing.w, 1024);
});

test('no failure of a pack picture is final, and each waits longer than the last', () => {
  const waits = (error: unknown) =>
    Array.from({ length: 12 }, (_, i) => packSourceWait(error, i + 1));
  [401, 403, 404, 410].forEach((status) => {
    const refused = waits(new PackMediaLoadError('refused', status));
    assert.equal(refused[0], 1000);
    assert.ok(refused.every((wait) => wait <= 300_000));
    assert.ok(refused.every((wait, i) => i === 0 || wait >= refused[i - 1]));
  });
  assert.equal(packSourceWait(new PackMediaLoadError('busy', 429, 7000), 1), 7000);
  assert.ok(waits(new InvalidPackMediaError('broken')).every(Number.isFinite));
  // A decode that took too long says nothing about the file.
  assert.equal(packSourceWait(new PackMediaDecodeTimeoutError('slow'), 5), 1000);
});
