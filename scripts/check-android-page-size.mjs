#!/usr/bin/env node
// Verify the ZIP and ELF alignment of an Android app with the build's Android tools: a
// signed APK; an app bundle (.aab), whose native libraries are checked (the APKs a store
// makes from it are aligned by bundletool, not by us); or an APK set (.apks) that
// bundletool made from a bundle, every APK of which is checked as a device receives it.
//   node scripts/check-android-page-size.mjs <apk|aab|apks> <zipalign> <llvm-objdump>
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipEntries } from './check-android-apk.mjs';
import { nativeLibraries } from './check-android-size.mjs';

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

/**
 * What a zip archive with the entries `names` is: an app `bundle` (its base module's manifest
 * at `base/manifest/AndroidManifest.xml`), an APK `set` (bundletool's table of contents
 * `toc.pb` beside APKs), or an `apk`.
 */
export function archiveKind(names) {
  if (names.includes('base/manifest/AndroidManifest.xml')) return 'bundle';
  if (names.includes('toc.pb') && names.some((name) => name.endsWith('.apk'))) return 'set';
  return 'apk';
}

/** Checks the ELF alignment of the native libraries of one archive; returns how many there are. */
function checkLibraries(label, archive, objdump, temp) {
  const { names, read } = zipEntries(archive);
  const libraries = nativeLibraries(names);
  const library = join(temp, 'library.so');
  for (const name of libraries) {
    writeFileSync(library, read(name));
    const headers = execFileSync(objdump, ['-p', library], { encoding: 'utf8' });
    requireAlignedLoadSegments(`${label}: ${name}`, headers);
  }
  return libraries.length;
}

function checkApp(path, zipalign, objdump) {
  const bytes = readFileSync(path);
  const kind = archiveKind(zipEntries(bytes).names);
  const temp = mkdtempSync(join(tmpdir(), 'dirac-apk-'));
  try {
    let libraries = 0;
    if (kind === 'set') {
      const { names, read } = zipEntries(bytes);
      const apks = names.filter((name) => name.endsWith('.apk'));
      for (const name of apks) {
        const apk = join(temp, 'split.apk');
        writeFileSync(apk, read(name));
        execFileSync(zipalign, ['-c', '-P', '16', '4', apk], { stdio: 'inherit' });
        libraries += checkLibraries(name, readFileSync(apk), objdump, temp);
      }
      if (!libraries) throw new Error(`${path} contains no native libraries`);
      console.log(`${path}: ZIP alignment of ${apks.length} APKs and ${libraries} native libraries pass the 16 KB check.`);
      return;
    }
    if (kind === 'apk') execFileSync(zipalign, ['-c', '-P', '16', '4', path], { stdio: 'inherit' });
    libraries = checkLibraries(path, bytes, objdump, temp);
    if (!libraries) throw new Error(`${path} contains no native libraries`);
    const what = kind === 'apk' ? 'ZIP alignment and ' : '';
    console.log(`${path}: ${what}${libraries} native libraries pass the 16 KB check.`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [app, zipalign, objdump] = process.argv.slice(2);
  try {
    if (!objdump) throw new Error('usage: check-android-page-size.mjs <apk|aab|apks> <zipalign> <llvm-objdump>');
    checkApp(app, zipalign, objdump);
  } catch (error) {
    console.error(`check-android-page-size: ${error.message}`);
    process.exitCode = 1;
  }
}
