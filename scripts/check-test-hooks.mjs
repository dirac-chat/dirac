#!/usr/bin/env node
// Fails when a shipped build of the app has the backend's `test-hooks`
// feature: the native core as the desktop and Android apps build it (the
// Tauri shell and `dirac-host-tauri`) and the web client's `dirac-host-web`.
//
// Why: that feature exists for the backend's own tests only. Among other
// test aids it lets a live test's setup send an event through `raw.request`
// (a transaction ID that starts with `test-raw-`), which every other build
// refuses, so that no message goes around the commands that decide whether
// it may go in plaintext. Only `dirac-core`'s own dev-dependency on itself
// turns it on; a shipped host must never.
//
// Reads the resolved features with `cargo tree` (no build).
//
//     node scripts/check-test-hooks.mjs

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

/** The shipped hosts: the manifest, the package and the target it is built for. */
export const HOSTS = [
  {
    manifest: 'backend/Cargo.toml',
    pkg: 'dirac-host-web',
    target: 'wasm32-unknown-unknown',
  },
  { manifest: 'backend/Cargo.toml', pkg: 'dirac-host-tauri' },
  { manifest: 'src-tauri/Cargo.toml', pkg: null },
];

/**
 * The features `dirac-core` is built with, from `cargo tree -f "{p} {f}"`
 * output, or null when the tree has no `dirac-core`.
 */
export function coreFeatures(tree) {
  for (const line of tree.split('\n')) {
    const match = line.match(/(?:^|[\s─└├│]+)dirac-core v\S+(?: \([^)]*\))?(?: (\S*))?\s*$/);
    if (match) return (match[1] ?? '').split(',').filter(Boolean);
  }
  return null;
}

/** What is wrong with the shipped hosts, one line each; empty when nothing. */
export async function check(root, tree = cargoTree) {
  // The first cargo call installs the toolchain where it is missing, which
  // two at once cannot: they trip over each other's download.
  if (tree === cargoTree) await execFileAsync('cargo', ['--version'], { cwd: root });
  const results = await Promise.all(
    HOSTS.map(async (host) => {
      const name = host.pkg ?? host.manifest;
      const features = coreFeatures(await tree(root, host));
      if (features === null) return `${name}: no dirac-core in its dependencies`;
      if (features.includes('test-hooks')) return `${name}: builds dirac-core with test-hooks`;
      return null;
    })
  );
  return results.filter(Boolean);
}

async function cargoTree(root, host) {
  const args = [
    'tree',
    '--locked',
    '--manifest-path',
    path.join(root, host.manifest),
    '-e',
    'normal,build',
    '-f',
    '{p} {f}',
  ];
  if (host.pkg) args.push('-p', host.pkg);
  if (host.target) args.push('--target', host.target);
  const { stdout } = await execFileAsync('cargo', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const problems = await check(root);
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log('no shipped host builds dirac-core with test-hooks');
}
