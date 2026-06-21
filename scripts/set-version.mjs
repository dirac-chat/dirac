#!/usr/bin/env node
// Single source-of-truth version bump for a desktop/Android release.
//
//   npm run set-version <x.y.z>
//
// Writes the discrete release version into every native file that must agree
// (preflight in .github/workflows/release.yml enforces tauri.conf.json == package.json ==
// Cargo.toml == tag) and keeps both lockfiles in sync. The in-app displayed
// version is NOT set here -- it is injected at build time from tauri.conf.json
// by scripts/build-cinny.mjs, so there is nothing else to bump.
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
  if (after === before) {
    console.error(`!  ${rel}: version string not found -- left unchanged`);
    process.exitCode = 1;
  } else {
    writeFileSync(path, after);
    console.log(`✓  ${rel}`);
  }
}

// JSON: the top-level "version" field (first occurrence).
const bumpTopVersion = (s) => s.replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`);

edit('package.json', bumpTopVersion);
edit('src-tauri/tauri.conf.json', bumpTopVersion);

// Cargo.toml: the [package] version.
edit('src-tauri/Cargo.toml', (s) =>
  s.replace(/(\[package\][\s\S]*?\nversion\s*=\s*")[^"]+(")/, `$1${version}$2`)
);

// Cargo.lock: the dirac package entry.
edit('src-tauri/Cargo.lock', (s) =>
  s.replace(/(name = "dirac"\nversion = ")[^"]+(")/, `$1${version}$2`)
);

// package-lock.json: both "dirac" entries (root + packages."").
edit('package-lock.json', (s) =>
  s.replace(/("name"\s*:\s*"dirac",\s*\n\s*"version"\s*:\s*")[^"]+(")/g, `$1${version}$2`)
);

console.log(`\nVersion set to ${version}. Review with: git diff`);
