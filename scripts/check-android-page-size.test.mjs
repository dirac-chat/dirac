import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveKind, requireAlignedLoadSegments } from './check-android-page-size.mjs';

const name = 'lib/arm64-v8a/libexample.so';
const load = (power) => `    LOAD off 0x00004000 vaddr 0x00004000 paddr 0x00004000 align 2**${power}`;

test('every ELF LOAD segment must be aligned to at least 16 KB', () => {
  assert.doesNotThrow(() => requireAlignedLoadSegments(name, `${load(14)}\n${load(16)}`));
  assert.throws(() => requireAlignedLoadSegments(name, `${load(14)}\n${load(12)}`), /libexample\.so.*16 KB/);
  assert.throws(() => requireAlignedLoadSegments(name, '    LOAD off 0x00004000'), /16 KB/);
  assert.throws(() => requireAlignedLoadSegments(name, '    DYNAMIC align 2**14'), /no ELF LOAD/);
});

test('a bundle, an APK set and an APK are told apart by their entries', () => {
  assert.equal(archiveKind(['BundleConfig.pb', 'base/manifest/AndroidManifest.xml', 'base/lib/arm64-v8a/a.so']), 'bundle');
  assert.equal(archiveKind(['toc.pb', 'splits/base-master.apk', 'splits/base-arm64_v8a.apk']), 'set');
  assert.equal(archiveKind(['AndroidManifest.xml', 'classes.dex', 'lib/arm64-v8a/a.so']), 'apk');
  // An APK that happens to hold a file named toc.pb is still an APK.
  assert.equal(archiveKind(['AndroidManifest.xml', 'toc.pb']), 'apk');
});
