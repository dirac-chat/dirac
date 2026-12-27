#!/usr/bin/env node
// Checks a built Android app before it is signed or installed: the classes
// the native backend calls over JNI must be in it. They are looked up by name
// only at the first https connection, so an app without them starts and then
// fails every https request; the build fails here instead. It reads an APK or
// an Android App Bundle (the .aab Google Play takes), whose dex files are in
// its base module. The app must also have exactly the calls it was built for
// (calls-build.mjs): a release's, unless `--calls` names others.
//
//   node scripts/check-android-apk.mjs <apk|aab> [--calls element|own]

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { RELEASED_CALLS, callsOf, callsProblem } from './calls-build.mjs';

/**
 * Classes the app must contain, as dex type descriptors: rustls-platform-
 * verifier's Kotlin component, which checks every https certificate (kept by
 * name through shrinking by `proguard-rustls.pro`, see prepare-android.mjs).
 */
export const requiredClasses = ['Lorg/rustls/platformverifier/CertificateVerifier;'];

/** The entries of a zip archive (an APK or an app bundle), by name, as their stored bytes. */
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
  /** The bytes `name` takes in the archive, compressed as it is stored. */
  const storedSize = (name) => entries.get(name)?.size ?? 0;
  return { names: [...entries.keys()], read, storedSize };
}

/** Reads the unsigned LEB128 number at `at` in `bytes`: its value and length. */
function uleb128(bytes, at) {
  let value = 0;
  let length = 0;
  let byte;
  do {
    byte = bytes[at + length];
    value |= (byte & 0x7f) << (7 * length);
    length += 1;
  } while (byte & 0x80 && length < 5);
  return { value, length };
}

/**
 * The dex format versions Android's runtime loads, as the header writes them.
 * Not `041`: its header is longer than the 0x70 bytes read here, and Android
 * documents it as experimental, so no release build writes it.
 */
export const dexVersions = ['035\0', '037\0', '038\0', '039\0', '040\0'];

/** The Adler-32 checksum of `bytes`, which a dex header carries. */
export function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * The classes a dex file defines, as type descriptors: those of its
 * `class_defs` section. A class the file only refers to (its name in the
 * string or type table, as code that calls it has) is not among them. The
 * file is checked as Android's loader checks it before it loads a class:
 * its magic and a version the runtime knows, its byte order, its declared
 * size and header size, its checksum, its map, and that each section it
 * reads lies whole inside the file. It is not the runtime's full check: the
 * Android suite, which installs and starts the app, is.
 */
export function definedClasses(dex) {
  const fail = (what) => {
    throw new Error(`a damaged dex file: ${what}`);
  };
  if (dex.length < 0x70) fail('shorter than its header');
  if (
    dex.toString('latin1', 0, 4) !== 'dex\n' ||
    !dexVersions.includes(dex.toString('latin1', 4, 8))
  ) {
    throw new Error('not a dex file');
  }
  if (dex.readUInt32LE(0x28) !== 0x12345678) fail('not little-endian');
  const fileSize = dex.readUInt32LE(0x20);
  if (fileSize !== dex.length) fail(`declares ${fileSize} bytes but has ${dex.length}`);
  if (dex.readUInt32LE(0x24) !== 0x70) fail('an unknown header size');
  if (dex.readUInt32LE(0x08) !== adler32(dex.subarray(0x0c))) fail('a wrong checksum');
  const mapOff = dex.readUInt32LE(0x34);
  if (mapOff < 0x70 || mapOff % 4 !== 0 || mapOff + 4 > fileSize) fail('no map');
  if (mapOff + 4 + 12 * dex.readUInt32LE(mapOff) > fileSize) fail('a map outside it');
  const section = (sizeAt, name, stride) => {
    const size = dex.readUInt32LE(sizeAt);
    const off = dex.readUInt32LE(sizeAt + 4);
    if (size > 0 && (off < 0x70 || off + size * stride > fileSize))
      fail(`its ${name} lie outside it`);
    return { size, off };
  };
  const strings = section(0x38, 'string ids', 4);
  const types = section(0x40, 'type ids', 4);
  const classes = section(0x60, 'class definitions', 32);
  const string = (index) => {
    if (index >= strings.size) fail('a string index out of range');
    const data = dex.readUInt32LE(strings.off + 4 * index);
    if (data < 0x70 || data >= fileSize) fail('string data outside it');
    const start = data + uleb128(dex, data).length;
    const end = dex.indexOf(0, start);
    if (start >= fileSize || end < 0) fail('an unterminated string');
    // Modified UTF-8; type descriptors of the classes looked for are ASCII.
    return dex.toString('utf8', start, end);
  };
  const defined = new Set();
  for (let i = 0; i < classes.size; i += 1) {
    const type = dex.readUInt32LE(classes.off + 32 * i);
    if (type >= types.size) fail('a class definition of an unknown type');
    defined.add(string(dex.readUInt32LE(types.off + 4 * type)));
  }
  return defined;
}

/**
 * Where the dex files of an app archive with the entries `names` are: at the
 * top of an APK, in `base/dex/` of an app bundle (which has its base module's
 * manifest at `base/manifest/AndroidManifest.xml`).
 */
export function dexDirectory(names) {
  return names.includes('base/manifest/AndroidManifest.xml') ? 'base/dex/' : '';
}

/**
 * The dex files of an APK in the order Android loads them: `classes.dex`,
 * then `classes2.dex`, `classes3.dex` and on until a number is missing. One
 * after a gap is never loaded. In an app bundle they are those of `base/dex/`.
 */
export function loadedDexNames(names, directory = dexDirectory(names)) {
  const present = new Set(names);
  const loaded = [];
  for (let n = 1; ; n += 1) {
    const name = `${directory}${n === 1 ? 'classes.dex' : `classes${n}.dex`}`;
    if (!present.has(name)) break;
    loaded.push(name);
  }
  return loaded;
}

/** The required classes `apk` (the bytes of an APK or app bundle) does not define in a dex file Android loads. */
export function missingClasses(apk, required = requiredClasses) {
  const { names, read } = zipEntries(apk);
  const defined = new Set(loadedDexNames(names).flatMap((name) => [...definedClasses(read(name))]));
  return required.filter((descriptor) => !defined.has(descriptor));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [apkPath, option, named] = process.argv.slice(2);
  try {
    if (!apkPath || (option !== undefined && (option !== '--calls' || !named))) {
      throw new Error('usage: check-android-apk.mjs <apk|aab> [--calls element|own]');
    }
    const calls = named ? callsOf({ DIRAC_CALLS: named }) : RELEASED_CALLS;
    const app = readFileSync(apkPath);
    const missing = missingClasses(app);
    if (missing.length > 0) {
      throw new Error(
        `${apkPath} lacks ${missing.join(
          ', '
        )}: https would fail in this app. Prepare the Android project (scripts/prepare-android.mjs) and build again.`
      );
    }
    const wrong = callsProblem(zipEntries(app), calls);
    if (wrong) throw new Error(`${apkPath}: ${wrong}. DIRAC_CALLS decides it.`);
    console.log(
      `${apkPath}: the certificate verifier's classes are there, and the calls are "${calls}".`
    );
  } catch (error) {
    console.error(`check-android-apk: ${error.message}`);
    process.exitCode = 1;
  }
}
