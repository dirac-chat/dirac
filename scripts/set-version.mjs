#!/usr/bin/env node
// One command to set the version everywhere, across BOTH repos.
//
//   npm run set-version <x.y.z>
//
// Updates every file that carries the version so a release is consistent and
// you never hunt them down by hand:
//   desktop: package.json, src-tauri/tauri.conf.json, src-tauri/Cargo.toml,
//            src-tauri/Cargo.lock, package-lock.json
//   dirac:   web/package.json, web/package-lock.json  (the web client /
//            displayed __APP_VERSION__; lives in the submodule)
//
// CI preflight enforces tauri.conf.json == package.json == Cargo.toml == tag.
// The dirac/* edits land in the submodule working tree and must be committed in
// the dirac repo (then the desktop submodule pointer bumped) -- see AGENTS.md.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];

if (!version || !/^\d+\.\d+\.\d+([-+].*)?$/.test(version)) {
  console.error(`Usage: npm run set-version <x.y.z>\nGot: ${version ?? '(nothing)'}`);
  process.exit(1);
}

function edit(rel, transform) {
  const path = join(root, rel);
  const before = readFileSync(path, 'utf8');
  const after = transform(before);
  if (after === before && before.includes(`"${version}"`)) {
    console.log(`=  ${rel} (already ${version})`);
  } else if (after === before) {
    console.error(`!  ${rel}: version string not found -- left unchanged`);
    process.exitCode = 1;
  } else {
    writeFileSync(path, after);
    console.log(`✓  ${rel}`);
  }
}

// JSON: the top-level "version" field (first occurrence).
const bumpTopVersion = (s) => s.replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`);
// npm lockfile: the "dirac" entries only (root + packages."") -- never a dep
// that happens to share the version number.
const bumpDiracLock = (s) =>
  s.replace(/("name"\s*:\s*"dirac",\s*\n\s*"version"\s*:\s*")[^"]+(")/g, `$1${version}$2`);

// --- desktop / native release files ---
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

// --- dirac web client (submodule): the displayed __APP_VERSION__ + lock sync ---
edit('web/package.json', bumpTopVersion);
edit('web/package-lock.json', bumpDiracLock);

console.log(`\nVersion set to ${version} (desktop + dirac). Review with: git diff && git -C web diff`);
