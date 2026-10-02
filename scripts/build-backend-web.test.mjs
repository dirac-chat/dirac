import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cliVersion, lockedVersion } from './build-backend-web.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('reads a locked version out of a lock file', () => {
  const lock = [
    '[[package]]',
    'name = "wasm-bindgen-futures"',
    'version = "0.4.50"',
    '',
    '[[package]]',
    'name = "wasm-bindgen"',
    'version = "0.2.100"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    '',
  ].join('\n');
  assert.equal(lockedVersion(lock, 'wasm-bindgen'), '0.2.100');
  assert.equal(lockedVersion(lock.replaceAll('\n', '\r\n'), 'wasm-bindgen'), '0.2.100');
  assert.throws(() => lockedVersion(lock, 'wasm-bindgen-cli'), /not in the lock file/);
});

test('reads the version the command reports', () => {
  assert.equal(cliVersion('wasm-bindgen 0.2.100\n'), '0.2.100');
  assert.equal(cliVersion('wasm-bindgen 0.2.100 (abc123 2025-01-01)'), '0.2.100');
  assert.equal(cliVersion(''), undefined);
});

test('the backend lock file names a wasm-bindgen version', () => {
  const lock = readFileSync(join(repoRoot, 'backend/Cargo.lock'), 'utf8');
  assert.match(lockedVersion(lock, 'wasm-bindgen'), /^\d+\.\d+\.\d+$/);
});
