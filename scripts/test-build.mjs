#!/usr/bin/env node
// The version of a test build (.github/workflows/test-builds.yml): the app's
// version with `-test.` and the short commit, and for Android a version code
// that rises with every run of the workflow.
//
//   node scripts/test-build.mjs version <commit> <run number>
//     prints `version=...` and `version-code=...` (for GITHUB_OUTPUT)
//   node scripts/test-build.mjs config <commit> <run number> <file>
//     writes the Tauri configuration that gives a build that version
//   node scripts/test-build.mjs desktop <linux> <windows> <macos>
//     prints `desktop=...`, the desktop jobs' matrix for the platforms given
//     as `true` (the workflow's inputs), and `desktop-count=...`

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isVersion } from './version.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Where test builds' version codes start. They increase with the workflow
 * run number, independently of release codes for the production package.
 */
export const TEST_VERSION_CODE_BASE = 1_000_000_000;

/** The largest version code Android and Google Play accept. */
export const MAX_VERSION_CODE = 2_100_000_000;

/** The app's own version, from src-tauri/tauri.conf.json. */
export function appVersion() {
  return JSON.parse(readFileSync(join(repoRoot, 'src-tauri/tauri.conf.json'), 'utf8')).version;
}

/**
 * `base` with `-test.` and the first seven characters of `commit`, or with
 * `.test.` after a pre-release (2.0.0-alpha.1.test.abc1234). A short commit of
 * digits alone gets a `g` before it (as in `git describe`): a number with a
 * leading zero is not a valid semver identifier.
 */
export function testVersion(base, commit) {
  if (!isVersion(base)) throw new Error(`not a release version: ${base}`);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit hash: ${commit}`);
  const short = commit.slice(0, 7);
  return `${base}${base.includes('-') ? '.' : '-'}test.${/^\d+$/.test(short) ? `g${short}` : short}`;
}

/** The Android version code of the workflow's run `runNumber`. */
export function testVersionCode(runNumber) {
  if (!/^[1-9]\d*$/.test(String(runNumber))) throw new Error(`not a run number: ${runNumber}`);
  const code = TEST_VERSION_CODE_BASE + Number(runNumber);
  if (code > MAX_VERSION_CODE) throw new Error(`version code ${code} is above Android's limit`);
  return code;
}

/**
 * The desktop platforms: the runner and the bundles of release.yml's desktop
 * job for each (scripts/release-workflow.test.mjs keeps the two the same).
 */
export const desktopPlatforms = {
  linux: { name: 'linux', os: 'ubuntu-24.04', args: '' },
  windows: { name: 'windows', os: 'windows-2025', args: '--bundles nsis' },
  macos: { name: 'macos', os: 'macos-15', args: '--target universal-apple-darwin --bundles app,dmg' },
};

/** The matrix `include` of the platforms `selected` (name to `true` or `'true'`). */
export function desktopMatrix(selected) {
  return Object.keys(desktopPlatforms)
    .filter((name) => selected[name] === true || selected[name] === 'true')
    .map((name) => desktopPlatforms[name]);
}

/** The Tauri configuration (merged with `--config`) for a test build. */
export function testConfig(version, versionCode) {
  return { version, bundle: { android: { versionCode } } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, commit, runNumber, file] = process.argv.slice(2);
    if (command === 'desktop') {
      const [linux, windows, macos] = process.argv.slice(3);
      const include = desktopMatrix({ linux, windows, macos });
      process.stdout.write(`desktop=${JSON.stringify(include)}\ndesktop-count=${include.length}\n`);
    } else if (command === 'version') {
      const version = testVersion(appVersion(), commit);
      const code = testVersionCode(runNumber);
      process.stdout.write(`version=${version}\nversion-code=${code}\n`);
    } else if (command === 'config' && file) {
      const version = testVersion(appVersion(), commit);
      writeFileSync(file, `${JSON.stringify(testConfig(version, testVersionCode(runNumber)), null, 2)}\n`);
    } else {
      throw new Error('usage: test-build.mjs version|config <commit> <run number> [file], or desktop <linux> <windows> <macos>');
    }
  } catch (error) {
    console.error(`test-build: ${error.message}`);
    process.exitCode = 1;
  }
}
