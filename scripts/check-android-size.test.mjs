import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundleModulesSize, elfSections, limits, nativeLibraries, sizeProblems, symbolTableAllowance } from './check-android-size.mjs';

/** A little-endian ELF file of `bits` (32 or 64) with `sections` (name to size), its contents zero. */
function elf(bits, sections) {
  const wide = bits === 64;
  const all = [['', 0], ...Object.entries(sections), ['.shstrtab', 0]];
  const names = Buffer.from(`${all.map(([name]) => name).join('\0')}\0`);
  const headerSize = wide ? 64 : 52;
  const entrySize = wide ? 64 : 40;
  const tableAt = headerSize + names.length;
  const file = Buffer.alloc(tableAt + all.length * entrySize);
  file.writeUInt32BE(0x7f454c46, 0);
  file[4] = wide ? 2 : 1;
  file[5] = 1;
  names.copy(file, headerSize);
  if (wide) file.writeBigUInt64LE(BigInt(tableAt), 0x28);
  else file.writeUInt32LE(tableAt, 0x20);
  file.writeUInt16LE(entrySize, wide ? 0x3a : 0x2e);
  file.writeUInt16LE(all.length, wide ? 0x3c : 0x30);
  file.writeUInt16LE(all.length - 1, wide ? 0x3e : 0x32);
  let nameAt = 0;
  all.forEach(([name, size], i) => {
    const at = tableAt + i * entrySize;
    file.writeUInt32LE(nameAt, at);
    const offset = name === '.shstrtab' ? headerSize : 0;
    const length = name === '.shstrtab' ? names.length : size;
    if (wide) {
      file.writeBigUInt64LE(BigInt(offset), at + 0x18);
      file.writeBigUInt64LE(BigInt(length), at + 0x20);
    } else {
      file.writeUInt32LE(offset, at + 0x10);
      file.writeUInt32LE(length, at + 0x14);
    }
    nameAt += Buffer.byteLength(name) + 1;
  });
  return file;
}

/** A zip archive of `files` (name to bytes), stored, as an APK keeps its native libraries. */
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const stripped = { '.dynsym': 5000, '.text': 74_000_000, '.rodata': 24_000_000 };
// Sizes as the unstripped arm64 library of 2026-12 had them.
const unstripped = { ...stripped, '.symtab': 15_900_000, '.strtab': 41_100_000 };

test('reads the section names and sizes of 32- and 64-bit libraries', () => {
  for (const bits of [32, 64]) {
    assert.deepEqual(elfSections(elf(bits, { '.text': 7, '.symtab': 9 })), [
      { name: '', size: 0 },
      { name: '.text', size: 7 },
      { name: '.symtab', size: 9 },
      { name: '.shstrtab', size: 25 },
    ]);
  }
  assert.throws(() => elfSections(Buffer.from('not an elf file at all, but long enough to have a header')), /not an ELF file/);
  const damaged = elf(64, { '.text': 1 });
  damaged.writeBigUInt64LE(BigInt(damaged.length), 0x28);
  assert.throws(() => elfSections(damaged), /damaged ELF section table/);
});

test('a stripped APK within its bounds passes', () => {
  const apk = zip({ 'lib/arm64-v8a/libdirac_lib.so': elf(64, stripped), 'lib/armeabi-v7a/libdirac_lib.so': elf(32, stripped) });
  assert.deepEqual(sizeProblems(apk, 212_000_000), []);
  // What a strip leaves of the symbol table: its null symbol.
  const emptyTable = zip({ 'lib/arm64-v8a/libdirac_lib.so': elf(64, { ...stripped, '.symtab': 24 }) });
  assert.deepEqual(sizeProblems(emptyTable), []);
});

test('symbols, debug sections and oversized files fail', () => {
  const apk = zip({
    'lib/arm64-v8a/libdirac_lib.so': elf(64, unstripped),
    'lib/armeabi-v7a/libdirac_lib.so': elf(32, { ...stripped, '.debug_line': 100 }),
    'assets/index.html': Buffer.from('<html>'),
  });
  assert.deepEqual(sizeProblems(apk, 319_900_000), [
    `the APK is 319.9 MB, more than ${limits.apk / 1e6} MB`,
    'lib/arm64-v8a/libdirac_lib.so is not stripped: it has .symtab (15.9 MB)',
    'lib/armeabi-v7a/libdirac_lib.so is not stripped: it has .debug_line (0.0 MB)',
  ]);
  const justOver = zip({ 'lib/x86_64/libdirac_lib.so': elf(64, { ...stripped, '.symtab': symbolTableAllowance + 1 }) });
  assert.match(sizeProblems(justOver)[0], /not stripped/);
  const bounds = { apk: limits.apk, library: 100 };
  assert.deepEqual(sizeProblems(zip({ 'lib/arm64-v8a/libdirac_lib.so': elf(64, stripped) }), 1, bounds), [
    `lib/arm64-v8a/libdirac_lib.so is 0.0 MB, more than ${100 / 1e6} MB`,
  ]);
  assert.deepEqual(sizeProblems(zip({ 'classes.dex': Buffer.from('dex') })), ['the APK contains no native libraries']);
});

test('an app bundle is checked by the libraries of its base module', () => {
  const manifest = { 'base/manifest/AndroidManifest.xml': Buffer.from('manifest') };
  const bundle = zip({
    ...manifest,
    'base/lib/arm64-v8a/libdirac_lib.so': elf(64, stripped),
    'base/lib/armeabi-v7a/libdirac_lib.so': elf(32, unstripped),
  });
  assert.deepEqual(sizeProblems(bundle, 319_900_000), [
    `the bundle's modules are 319.9 MB, more than ${limits.apk / 1e6} MB`,
    'base/lib/armeabi-v7a/libdirac_lib.so is not stripped: it has .symtab (15.9 MB)',
  ]);
  assert.deepEqual(sizeProblems(zip(manifest)), ['the bundle contains no native libraries']);
  // Play's metadata (the native debug symbols) is not downloaded, so it does not count.
  const symbols = Buffer.alloc(4096, 1);
  const withSymbols = zip({ ...manifest, 'base/lib/arm64-v8a/libdirac_lib.so': elf(64, stripped), 'BUNDLE-METADATA/com.android.tools.build.debugsymbols/arm64-v8a/libdirac_lib.so.sym': symbols });
  assert.equal(bundleModulesSize({ names: ['BUNDLE-METADATA/a', 'base/b'], storedSize: (name) => (name === 'BUNDLE-METADATA/a' ? 40 : 7) }, 100), 60);
  assert.deepEqual(sizeProblems(withSymbols, limits.apk + 4000), []);
  assert.deepEqual(sizeProblems(withSymbols, limits.apk + 5000), [`the bundle's modules are ${((limits.apk + 5000 - 4096) / 1e6).toFixed(1)} MB, more than ${limits.apk / 1e6} MB`]);
  assert.deepEqual(nativeLibraries(['base/lib/x86_64/libdirac_lib.so', 'lib/x86/a.so', 'base/assets/lib/x.so', 'feature/lib/x86/b.so']), [
    'base/lib/x86_64/libdirac_lib.so',
    'lib/x86/a.so',
  ]);
});
