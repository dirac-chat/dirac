#!/usr/bin/env node
// Checks a built Android app before it is signed or installed: the classes
// the native backend calls over JNI must be in it. They are looked up by name
// only at the first https connection, so an app without them starts and then
// fails every https request; the build fails here instead.
//
//   node scripts/check-android-apk.mjs <apk>

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

/**
 * Classes the app must contain, as dex type descriptors: rustls-platform-
 * verifier's Kotlin component, which checks every https certificate (kept by
 * name through shrinking by `proguard-rustls.pro`, see prepare-android.mjs).
 */
export const requiredClasses = ['Lorg/rustls/platformverifier/CertificateVerifier;'];

/** The entries of a zip archive (an APK), by name, as their stored bytes. */
export function zipEntries(zip) {
  const endSignature = 0x06054b50;
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== endSignature) end -= 1;
  if (end < 0) throw new Error('not a zip archive');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('a damaged zip directory');
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    entries.set(name, { method, size, local });
    at += 46 + nameLength + extraLength + commentLength;
  }
  const read = (name) => {
    const entry = entries.get(name);
    if (!entry) return undefined;
    const { method, size, local } = entry;
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const stored = zip.subarray(start, start + size);
    if (method === 0) return stored;
    if (method === 8) return inflateRawSync(stored);
    throw new Error(`${name}: compression method ${method} is not supported`);
  };
  return { names: [...entries.keys()], read };
}

/** The required classes `apk` (its bytes) lacks. */
export function missingClasses(apk, required = requiredClasses) {
  const { names, read } = zipEntries(apk);
  const dexes = names.filter((name) => /^classes\d*\.dex$/.test(name)).map(read);
  return required.filter(
    (descriptor) => !dexes.some((dex) => dex.includes(Buffer.from(descriptor, 'utf8')))
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [apkPath] = process.argv.slice(2);
  try {
    if (!apkPath) throw new Error('usage: check-android-apk.mjs <apk>');
    const missing = missingClasses(readFileSync(apkPath));
    if (missing.length > 0) {
      throw new Error(
        `${apkPath} lacks ${missing.join(', ')}: https would fail in this app. Prepare the Android project (scripts/prepare-android.mjs) and build again.`
      );
    }
    console.log(`${apkPath}: the certificate verifier's classes are there.`);
  } catch (error) {
    console.error(`check-android-apk: ${error.message}`);
    process.exitCode = 1;
  }
}
