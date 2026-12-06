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

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
export function check(root, tree = cargoTree) {
  const problems = [];
  for (const host of HOSTS) {
    const name = host.pkg ?? host.manifest;
    const features = coreFeatures(tree(root, host));
    if (features === null) problems.push(`${name}: no dirac-core in its dependencies`);
    else if (features.includes('test-hooks'))
      problems.push(`${name}: builds dirac-core with test-hooks`);
  }
  return problems;
}

function cargoTree(root, host) {
  const args = [
    'tree',
    '--manifest-path',
    path.join(root, host.manifest),
    '-e',
    'normal,build',
    '-f',
    '{p} {f}',
  ];
  if (host.pkg) args.push('-p', host.pkg);
  if (host.target) args.push('--target', host.target);
  return execFileSync('cargo', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const problems = check(root);
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log('no shipped host builds dirac-core with test-hooks');
}
