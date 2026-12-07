#!/usr/bin/env node
// Checks that a built Android app ships stripped native libraries: none may
// carry a symbol table or debug sections, and neither the APK nor any library
// may grow past a bound. A release build once kept its libraries' symbols
// (about 55 MB of the 179 MB arm64 library) because Tauri's template keeps
// them for every build type (scripts/prepare-android-toolchain.mjs).
//
//   node scripts/check-android-size.mjs <apk>

import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipEntries } from './check-android-apk.mjs';

const MB = 1_000_000;

/**
 * The bounds, from the stripped build of 2026-12 (arm64 library about 122 MB,
 * armv7 about 88 MB, the universal APK about 212 MB) with room to grow. Raise
 * them on purpose when the app grows, never to let symbols back in.
 */
export const limits = { apk: 260 * MB, library: 150 * MB };

/** The largest symbol table a stripped library may keep; the app's own is 9 to 16 MB. */
export const symbolTableAllowance = 64 * 1024;

/** The sections of `elf` (a little-endian ELF file's bytes): their names and sizes. */
export function elfSections(elf) {
  if (elf.length < 52 || elf.readUInt32BE(0) !== 0x7f454c46) throw new Error('not an ELF file');
  const wide = elf[4] === 2;
  if (!wide && elf[4] !== 1) throw new Error('an ELF file of unknown class');
  if (elf[5] !== 1) throw new Error('not a little-endian ELF file');
  const word = (at) => (wide ? Number(elf.readBigUInt64LE(at)) : elf.readUInt32LE(at));
  const tableAt = word(wide ? 0x28 : 0x20);
  const entrySize = elf.readUInt16LE(wide ? 0x3a : 0x2e);
  const count = elf.readUInt16LE(wide ? 0x3c : 0x30);
  const namesIndex = elf.readUInt16LE(wide ? 0x3e : 0x32);
  if (count === 0) return [];
  if (tableAt + count * entrySize > elf.length || namesIndex >= count) throw new Error('a damaged ELF section table');
  const header = (i) => {
    const at = tableAt + i * entrySize;
    return { name: elf.readUInt32LE(at), offset: word(at + (wide ? 0x18 : 0x10)), size: word(at + (wide ? 0x20 : 0x14)) };
  };
  const names = header(namesIndex);
  if (names.offset + names.size > elf.length) throw new Error('a damaged ELF section name table');
  return Array.from({ length: count }, (_, i) => {
    const { name, size } = header(i);
    const start = names.offset + name;
    const end = elf.indexOf(0, start);
    return { name: elf.toString('latin1', start, end < 0 || end > names.offset + names.size ? start : end), size };
  });
}

/** What is wrong with the APK `apk` (its bytes) of `size` bytes: a list of findings. */
export function sizeProblems(apk, size = apk.length, bounds = limits) {
  const problems = [];
  if (size > bounds.apk) problems.push(`the APK is ${(size / MB).toFixed(1)} MB, more than ${bounds.apk / MB} MB`);
  const { names, read } = zipEntries(apk);
  const libraries = names.filter((name) => /^lib\/[^/]+\/[^/]+\.so$/.test(name));
  if (!libraries.length) problems.push('the APK contains no native libraries');
  for (const name of libraries) {
    const library = read(name);
    if (library.length > bounds.library) {
      problems.push(`${name} is ${(library.length / MB).toFixed(1)} MB, more than ${bounds.library / MB} MB`);
    }
    // A strip may leave an empty symbol table (its null symbol), never one of the app's symbols.
    const kept = elfSections(library).filter(({ name: section, size }) =>
      (section === '.symtab' && size > symbolTableAllowance) || (section.startsWith('.debug_') && size > 0));
    if (kept.length) {
      problems.push(`${name} is not stripped: it has ${kept.map(({ name: section, size }) => `${section} (${(size / MB).toFixed(1)} MB)`).join(', ')}`);
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [apkPath] = process.argv.slice(2);
  try {
    if (!apkPath) throw new Error('usage: check-android-size.mjs <apk>');
    const problems = sizeProblems(readFileSync(apkPath), statSync(apkPath).size);
    if (problems.length) throw new Error(`${apkPath}:\n  ${problems.join('\n  ')}`);
    console.log(`${apkPath}: ${(statSync(apkPath).size / MB).toFixed(1)} MB, native libraries stripped.`);
  } catch (error) {
    console.error(`check-android-size: ${error.message}`);
    process.exitCode = 1;
  }
}
