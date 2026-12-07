import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, versions } from './release.mjs';
import { release } from './changelog.mjs';
import { setVersion } from './set-version.mjs';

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
  const file = join(base, 'CHANGELOG.md');
  const changelog = readFileSync(file, 'utf8');
  const newest = /^## \[(v[^\]]+)\]/m.exec(changelog)[1];
  writeFileSync(file, changelog.replace(/^## \[Unreleased\][\s\S]*?(?=^## \[v)/m, '## [Unreleased]\n\n'));
  if (versions(base)['package.json'] === newest.slice(1)) {
    assert.ok(check(newest, base).trim().length > 0);
  } else {
    assert.throws(() => check(newest, base), /version fields do not match/);
  }
});

test('a stale version in either npm root package stops the release', (t) => {
  const base = copyOfRepo(t);
  const tag = `v${versions(base)['package.json']}`;
  for (const lock of ['package-lock.json', 'web/package-lock.json']) {
    const path = join(base, lock);
    const original = readFileSync(path, 'utf8');
    const data = JSON.parse(original);
    data.packages[''].version = '0.0.0';
    writeFileSync(path, JSON.stringify(data));
    assert.throws(() => check(tag, base), { message: new RegExp(`${lock} root package says 0\\.0\\.0`) });
    writeFileSync(path, original);
  }
});

test('a version with notes left in Unreleased is not prepared', (t) => {
  const base = copyOfRepo(t);
  const file = join(base, 'CHANGELOG.md');
  const changelog = readFileSync(file, 'utf8');
  const tag = `v${versions(base)['package.json']}`;
  const heading = /^## \[(v[^\]]+)\]/m;
  writeFileSync(file, changelog.replace(heading, `## [${tag}]`).replace(/^## \[Unreleased\]/m,
    '## [Unreleased]\n\n- Pending release notes.'));
  assert.throws(() => check(tag, base), /Unreleased.*must be empty/);
});

test('a tag is refused when a version field, the changelog or the tag itself is off', (t) => {
  const base = copyOfRepo(t);
  const current = `v${versions(base)['package.json']}`;
  assert.throws(() => check('v0.0.1', base), /version fields do not match v0\.0\.1/);
  assert.throws(() => check('1.2.3', base), /not a release tag/);
  assert.throws(() => check(`${current}-preview.1`, base), /not a release tag/);
  assert.throws(() => check('v2.0.0-alpha.01', base), /not a release tag/);
  assert.throws(() => check('v2.0.0+1', base), /not a release tag/);

  const conf = join(base, 'src-tauri/tauri.conf.json');
  writeFileSync(conf, readFileSync(conf, 'utf8').replace(/("version"\s*:\s*")[^"]+/, '$19.9.9'));
  assert.throws(() => check(current, base), /src-tauri\/tauri\.conf\.json says 9\.9\.9/);
});

test('a pre-release is prepared and checked like a release, each with its own notes', (t) => {
  const base = copyOfRepo(t);
  const file = join(base, 'CHANGELOG.md');
  // Start with an empty Unreleased section in the fixture.
  const startingNotes = readFileSync(file, 'utf8');
  writeFileSync(file, startingNotes.replace(/^## \[Unreleased\][\s\S]*?(?=^## \[v)/m, '## [Unreleased]\n\n'));
  const pending = (line) => writeFileSync(file, readFileSync(file, 'utf8').replace(/^## \[Unreleased\]\n/m, `## [Unreleased]\n\n${line}\n`));
  const quiet = () => {};
  for (const [version, line] of [['9.0.0-alpha.1', '- First alpha.'], ['9.0.0-alpha.2', '- Second alpha.'], ['9.0.0', '- The release.']]) {
    pending(line);
    // What release:prepare does, in this copy.
    const changelog = release(readFileSync(file, 'utf8'), version, '2026-12-08');
    assert.ok(setVersion(version, base, quiet, quiet));
    writeFileSync(file, changelog);
    assert.deepEqual(new Set(Object.values(versions(base))), new Set([version]));
    assert.equal(check(`v${version}`, base), `${line}\n`);
    if (version !== '9.0.0-alpha.1') assert.throws(() => check('v9.0.0-alpha.1', base), /version fields do not match/);
  }
  assert.match(readFileSync(file, 'utf8'), /^## \[v9\.0\.0\] - 2026-12-08\n\n- The release\.\n\n## \[v9\.0\.0-alpha\.2\] - 2026-12-08\n\n- Second alpha\.\n\n## \[v9\.0\.0-alpha\.1\] - 2026-12-08\n\n- First alpha\./m);
  assert.throws(() => setVersion('9.0.0-preview.1', base, quiet, quiet), /not a release version/);
});
