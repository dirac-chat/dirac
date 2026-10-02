import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, versions } from './release.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = [
  'package.json',
  'package-lock.json',
  'src-tauri/tauri.conf.json',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
  'web/package.json',
  'web/package-lock.json',
  'CHANGELOG.md',
];

function copyOfRepo(t) {
  const base = mkdtempSync(join(tmpdir(), 'dirac-release-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const file of files) {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    cpSync(join(root, file), join(base, file));
  }
  return base;
}

test('every version field in the repository agrees', () => {
  const found = versions();
  assert.equal(Object.keys(found).length, 7);
  assert.equal(new Set(Object.values(found)).size, 1, JSON.stringify(found));
});

test('the newest changelog section is releasable under its tag when the versions match it', (t) => {
  const base = copyOfRepo(t);
  const newest = /^## \[(v\d+\.\d+\.\d+)\]/m.exec(readFileSync(join(base, 'CHANGELOG.md'), 'utf8'))[1];
  if (versions(base)['package.json'] === newest.slice(1)) {
    assert.ok(check(newest, base).trim().length > 0);
  } else {
    assert.throws(() => check(newest, base), /version fields do not match/);
  }
});

test('a tag is refused when a version field, the changelog or the tag itself is off', (t) => {
  const base = copyOfRepo(t);
  const current = `v${versions(base)['package.json']}`;
  assert.throws(() => check('v0.0.1', base), /version fields do not match v0\.0\.1/);
  assert.throws(() => check('1.2.3', base), /not a release tag/);
  assert.throws(() => check(`${current}-rc.1`, base), /not a release tag/);

  const conf = join(base, 'src-tauri/tauri.conf.json');
  writeFileSync(conf, readFileSync(conf, 'utf8').replace(/("version"\s*:\s*")[^"]+/, '$19.9.9'));
  assert.throws(() => check(current, base), /src-tauri\/tauri\.conf\.json says 9\.9\.9/);
});
