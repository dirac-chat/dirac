#!/usr/bin/env node
// Sets the version in every file that carries it.
//
//   npm run set-version <x.y.z | x.y.z-alpha.N | x.y.z-beta.N | x.y.z-rc.N>
//
//   package.json, package-lock.json, src-tauri/tauri.conf.json, src-tauri/Cargo.toml,
//   src-tauri/Cargo.lock, web/package.json, web/package-lock.json
//
// `npm run release:prepare` calls this; `npm run release:check` (and the release
// workflow) refuses a tag unless all seven agree with it.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { isVersion } from './version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Writes `version` into the seven files under `base`. Returns whether every
 * file now carries it; `log` and `fail` get a line per file.
 */
export function setVersion(version, base = root, log = console.log, fail = console.error) {
  if (!isVersion(version)) throw new Error(`not a release version: ${version}`);
  let ok = true;
  const edit = (rel, transform) => {
    const path = join(base, rel);
    const before = readFileSync(path, 'utf8');
    const after = transform(before);
    if (after === before && before.includes(`"${version}"`)) {
      log(`=  ${rel} (already ${version})`);
    } else if (after === before) {
      fail(`!  ${rel}: version string not found -- left unchanged`);
      ok = false;
    } else {
      writeFileSync(path, after);
      log(`✓  ${rel}`);
    }
  };

  // JSON: the top-level "version" field (first occurrence).
  const bumpTopVersion = (s) => s.replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`);
  // npm lockfile: the "dirac" entries only (root + packages."") -- never a dep
  // that happens to share the version number.
  const bumpDiracLock = (s) =>
    s.replace(/("name"\s*:\s*"dirac",\s*\n\s*"version"\s*:\s*")[^"]+(")/g, `$1${version}$2`);

  // --- app shell ---
  edit('package.json', bumpTopVersion);
  edit('src-tauri/tauri.conf.json', bumpTopVersion);
  edit('src-tauri/Cargo.toml', (s) =>
    s.replace(/(\[package\][\s\S]*?\nversion\s*=\s*")[^"]+(")/, `$1${version}$2`)
  );
  // \r?\n: with core.autocrlf on Windows the working copy is CRLF.
  edit('src-tauri/Cargo.lock', (s) =>
    s.replace(/(name = "dirac"\r?\nversion = ")[^"]+(")/, `$1${version}$2`)
  );
  edit('package-lock.json', bumpDiracLock);

  // --- web client: the displayed __APP_VERSION__ + lock sync ---
  edit('web/package.json', bumpTopVersion);
  edit('web/package-lock.json', bumpDiracLock);
  return ok;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = process.argv[2];
  if (!isVersion(version)) {
    console.error(`Usage: npm run set-version <x.y.z | x.y.z-alpha.N | x.y.z-beta.N | x.y.z-rc.N>\nGot: ${version ?? '(nothing)'}`);
    process.exit(1);
  }
  if (setVersion(version)) {
    console.log(`\nVersion set to ${version} in all seven files. Review with: git diff`);
  } else {
    process.exitCode = 1;
  }
}
