#!/usr/bin/env node
// Verify the ZIP and ELF alignment of the signed APK with the build's Android tools.
//   node scripts/check-android-page-size.mjs <apk> <zipalign> <llvm-objdump>
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipEntries } from './check-android-apk.mjs';

export function requireAlignedLoadSegments(name, headers) {
  const segments = headers.split(/\r?\n/).filter((line) => /^\s*LOAD\s/.test(line));
  if (!segments.length) throw new Error(`${name} has no ELF LOAD segments`);
  for (const segment of segments) {
    const alignment = /\balign 2\*\*(\d+)\s*$/.exec(segment);
    if (!alignment || Number(alignment[1]) < 14) {
      throw new Error(`${name} has a LOAD segment without 16 KB alignment: ${segment.trim()}`);
    }
  }
}

function checkApk(apk, zipalign, objdump) {
  execFileSync(zipalign, ['-c', '-P', '16', '4', apk], { stdio: 'inherit' });
  const { names, read } = zipEntries(readFileSync(apk));
  const libraries = names.filter((name) => /^lib\/[^/]+\/[^/]+\.so$/.test(name));
  if (!libraries.length) throw new Error(`${apk} contains no native libraries`);

  const temp = mkdtempSync(join(tmpdir(), 'dirac-apk-'));
  try {
    const library = join(temp, 'library.so');
    for (const name of libraries) {
      writeFileSync(library, read(name));
      const headers = execFileSync(objdump, ['-p', library], { encoding: 'utf8' });
      requireAlignedLoadSegments(name, headers);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  console.log(`${apk}: ZIP alignment and ${libraries.length} native libraries pass the 16 KB check.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [apk, zipalign, objdump] = process.argv.slice(2);
  try {
    if (!objdump) throw new Error('usage: check-android-page-size.mjs <apk> <zipalign> <llvm-objdump>');
    checkApk(apk, zipalign, objdump);
  } catch (error) {
    console.error(`check-android-page-size: ${error.message}`);
    process.exitCode = 1;
  }
}
