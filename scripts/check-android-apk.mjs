#!/usr/bin/env node
// Checks a built Android app before it is signed or installed: the classes
// the native backend calls over JNI must be in it. They are looked up by name
// only at the first https connection, so an app without them starts and then
// fails every https request; the build fails here instead.
//
//   node scripts/check-android-apk.mjs <apk>

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

/**
 * Classes the app must contain, as dex type descriptors: rustls-platform-
 * verifier's Kotlin component, which checks every https certificate (kept by
 * name through shrinking by `proguard-rustls.pro`, see prepare-android.mjs).
 */
export const requiredClasses = [
  "Lorg/rustls/platformverifier/CertificateVerifier;",
];

/** The entries of a zip archive (an APK), by name, as their stored bytes. */
export function zipEntries(zip) {
  const endSignature = 0x06054b50;
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== endSignature) end -= 1;
  if (end < 0) throw new Error("not a zip archive");
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (zip.readUInt32LE(at) !== 0x02014b50)
      throw new Error("a damaged zip directory");
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    entries.set(name, { method, size, local });
    at += 46 + nameLength + extraLength + commentLength;
  }
  const read = (name) => {
    const entry = entries.get(name);
    if (!entry) return undefined;
    const { method, size, local } = entry;
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const stored = zip.subarray(start, start + size);
    if (method === 0) return stored;
    if (method === 8) return inflateRawSync(stored);
    throw new Error(`${name}: compression method ${method} is not supported`);
  };
  return { names: [...entries.keys()], read };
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
 * The classes a dex file defines, as type descriptors: those of its
 * `class_defs` section. A class the file only refers to (its name in the
 * string or type table, as code that calls it has) is not among them.
 */
export function definedClasses(dex) {
  if (dex.length < 0x70 || dex.toString("latin1", 0, 4) !== "dex\n") {
    throw new Error("not a dex file");
  }
  const stringIdsSize = dex.readUInt32LE(0x38);
  const stringIdsOff = dex.readUInt32LE(0x3c);
  const typeIdsSize = dex.readUInt32LE(0x40);
  const typeIdsOff = dex.readUInt32LE(0x44);
  const classDefsSize = dex.readUInt32LE(0x60);
  const classDefsOff = dex.readUInt32LE(0x64);
  const string = (index) => {
    if (index >= stringIdsSize) throw new Error("a damaged dex string table");
    const data = dex.readUInt32LE(stringIdsOff + 4 * index);
    const start = data + uleb128(dex, data).length;
    const end = dex.indexOf(0, start);
    if (end < 0) throw new Error("a damaged dex string");
    // Modified UTF-8; type descriptors of the classes looked for are ASCII.
    return dex.toString("utf8", start, end);
  };
  const defined = new Set();
  for (let i = 0; i < classDefsSize; i += 1) {
    const type = dex.readUInt32LE(classDefsOff + 32 * i);
    if (type >= typeIdsSize) throw new Error("a damaged dex class definition");
    defined.add(string(dex.readUInt32LE(typeIdsOff + 4 * type)));
  }
  return defined;
}

/** The required classes `apk` (its bytes) does not define in any dex file. */
export function missingClasses(apk, required = requiredClasses) {
  const { names, read } = zipEntries(apk);
  const defined = new Set(
    names
      .filter((name) => /^classes\d*\.dex$/.test(name))
      .flatMap((name) => [...definedClasses(read(name))]),
  );
  return required.filter((descriptor) => !defined.has(descriptor));
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [apkPath] = process.argv.slice(2);
  try {
    if (!apkPath) throw new Error("usage: check-android-apk.mjs <apk>");
    const missing = missingClasses(readFileSync(apkPath));
    if (missing.length > 0) {
      throw new Error(
        `${apkPath} lacks ${missing.join(", ")}: https would fail in this app. Prepare the Android project (scripts/prepare-android.mjs) and build again.`,
      );
    }
    console.log(`${apkPath}: the certificate verifier's classes are there.`);
  } catch (error) {
    console.error(`check-android-apk: ${error.message}`);
    process.exitCode = 1;
  }
}
