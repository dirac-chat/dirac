#!/usr/bin/env node
// The app's release versions, for every release script: `X.Y.Z`, or a
// pre-release of it, `X.Y.Z-alpha.N`, `X.Y.Z-beta.N` or `X.Y.Z-rc.N` (N from
// 1, no leading zeros). Nothing looser: no build metadata, no other labels.
// Ordered as semver orders them, which is how the in-app updater compares
// them: 2.0.0-alpha.9 < 2.0.0-alpha.10 < 2.0.0-beta.1 < 2.0.0-rc.1 < 2.0.0.
//
//   node scripts/version.mjs android-code <version or tag>
//     prints the Android versionCode of that version
//   node scripts/version.mjs android-config <version or tag> <file>
//     writes the Tauri configuration that gives the Android build that code

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const number = '(?:0|[1-9]\\d*)';
/** A version, as a regular expression's source (no anchors, no `v`). */
export const VERSION_SOURCE = `${number}\\.${number}\\.${number}(?:-(?:alpha|beta|rc)\\.[1-9]\\d*)?`;
const VERSION = new RegExp(`^(${number})\\.(${number})\\.(${number})(?:-(alpha|beta|rc)\\.([1-9]\\d*))?$`);

/** The stages of a version, in their order; a release is the last. */
export const STAGES = ['alpha', 'beta', 'rc', 'release'];

/** `text` as { major, minor, patch, stage, n } (n 0 for a release), or undefined if it is not a version. */
export function parseVersion(text) {
  const match = typeof text === 'string' ? VERSION.exec(text) : null;
  if (!match) return undefined;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger) || (match[5] && !Number.isSafeInteger(Number(match[5])))) return undefined;
  return { major, minor, patch, stage: match[4] ?? 'release', n: match[5] ? Number(match[5]) : 0 };
}

export const isVersion = (text) => parseVersion(text) !== undefined;

/** Whether `tag` is `v` and a version. */
export const isTag = (tag) => typeof tag === 'string' && tag.startsWith('v') && isVersion(tag.slice(1));

/** The version of `text`, a version or a tag (`v` and a version), or undefined. */
export const versionOf = (text) => (typeof text === 'string' && isVersion(text.replace(/^v/, '')) ? text.replace(/^v/, '') : undefined);

/** Negative, 0 or positive as version `a` comes before, with or after `b` (tags or versions). */
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((text) => {
    const version = parseVersion(versionOf(text));
    if (!version) throw new Error(`not a release version: ${text}`);
    return version;
  });
  return x.major - y.major || x.minor - y.minor || x.patch - y.patch ||
    STAGES.indexOf(x.stage) - STAGES.indexOf(y.stage) || x.n - y.n;
}

/**
 * The Android versionCode of a version. Android refuses to install a lower
 * code over a higher one and Google Play refuses a repeated one, so every
 * published version, pre-releases included, gets a higher code than the one
 * before, and a release a higher code than all its pre-releases:
 *
 *   major * 100,000,000 + minor * 1,000,000 + patch * 1,000 + stage
 *
 * with stage alpha N = N, beta N = 300 + N, rc N = 600 + N (N up to 299, 299
 * and 398) and the release 999. 2.0.0-alpha.1 is 200,000,001 and 2.0.0 is
 * 200,000,999. Android's limit, 2,100,000,000, leaves majors up to 20, minors
 * up to 99 and patches up to 999.
 */
export function androidVersionCode(text) {
  const version = parseVersion(versionOf(text));
  if (!version) throw new Error(`not a release version: ${text}`);
  const { major, minor, patch, stage, n } = version;
  const limits = { alpha: [0, 299], beta: [300, 299], rc: [600, 398], release: [999, 0] };
  const [offset, most] = limits[stage];
  if (n > most) throw new Error(`${text}: a ${stage} number above ${most} has no Android versionCode`);
  if (minor > 99 || patch > 999) throw new Error(`${text}: a minor above 99 or a patch above 999 has no Android versionCode`);
  const code = major * 100_000_000 + minor * 1_000_000 + patch * 1_000 + offset + n;
  if (code > 2_100_000_000) throw new Error(`${text}: its Android versionCode ${code} is above Android's limit`);
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, version, file] = process.argv.slice(2);
    if (command === 'android-code' && version) {
      console.log(androidVersionCode(version));
    } else if (command === 'android-config' && version && file) {
      writeFileSync(file, `${JSON.stringify({ bundle: { android: { versionCode: androidVersionCode(version) } } }, null, 2)}\n`);
    } else {
      throw new Error('usage: version.mjs android-code <version> | android-config <version> <file>');
    }
  } catch (error) {
    console.error(`version: ${error.message}`);
    process.exitCode = 1;
  }
}
