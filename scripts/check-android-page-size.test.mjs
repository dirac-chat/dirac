import assert from 'node:assert/strict';
import test from 'node:test';
import { requireAlignedLoadSegments } from './check-android-page-size.mjs';

const name = 'lib/arm64-v8a/libexample.so';
const load = (power) => `    LOAD off 0x00004000 vaddr 0x00004000 paddr 0x00004000 align 2**${power}`;

test('every ELF LOAD segment must be aligned to at least 16 KB', () => {
  assert.doesNotThrow(() => requireAlignedLoadSegments(name, `${load(14)}\n${load(16)}`));
  assert.throws(() => requireAlignedLoadSegments(name, `${load(14)}\n${load(12)}`), /libexample\.so.*16 KB/);
  assert.throws(() => requireAlignedLoadSegments(name, '    LOAD off 0x00004000'), /16 KB/);
  assert.throws(() => requireAlignedLoadSegments(name, '    DYNAMIC align 2**14'), /no ELF LOAD/);
});
