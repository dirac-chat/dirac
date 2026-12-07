import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_VERSION_CODE,
  desktopMatrix,
  desktopPlatforms,
  TEST_VERSION_CODE_BASE,
  appVersion,
  testConfig,
  testVersion,
  testVersionCode,
} from './test-build.mjs';

const script = fileURLToPath(new URL('./test-build.mjs', import.meta.url));
const commit = 'c0ffee1d2e3f40516273849a5b6c7d8e9f0a1b2c';

test('a test version is the app version, test and the short commit', () => {
  assert.equal(testVersion('1.9.3', commit), '1.9.3-test.c0ffee1');
  // Digits alone would be a number, and with a leading zero no semver at all.
  assert.equal(testVersion('2.0.0', `0123456${commit.slice(7)}`), '2.0.0-test.g0123456');
  assert.equal(testVersion('2.0.0', `1234567${commit.slice(7)}`), '2.0.0-test.g1234567');
  assert.equal(testVersion('2.0.0-alpha.1', commit), '2.0.0-alpha.1.test.c0ffee1');
  assert.equal(testVersion('2.0.0-rc.12', `0123456${commit.slice(7)}`), '2.0.0-rc.12.test.g0123456');
  assert.throws(() => testVersion('1.9.3-test.c0ffee1', commit), /not a release version/);
  assert.throws(() => testVersion('2.0.0-alpha.01', commit), /not a release version/);
  assert.throws(() => testVersion('1.9.3', 'c0ffee1'), /not a full commit hash/);
  assert.throws(() => testVersion('1.9.3', commit.toUpperCase()), /not a full commit hash/);
});

test('test version codes rise with the run and stay within the Android limit', () => {
  assert.equal(testVersionCode(1), TEST_VERSION_CODE_BASE + 1);
  assert.equal(testVersionCode('42'), TEST_VERSION_CODE_BASE + 42);
  assert.ok(testVersionCode(43) > testVersionCode(42));
  assert.equal(testVersionCode(MAX_VERSION_CODE - TEST_VERSION_CODE_BASE), MAX_VERSION_CODE);
  for (const bad of ['0', '-1', '1.5', '', '01', 'x', undefined]) {
    assert.throws(() => testVersionCode(bad), /not a run number/, String(bad));
  }
  assert.throws(() => testVersionCode(MAX_VERSION_CODE), /above Android's limit/);
});

test('the command line prints the outputs and writes the Tauri configuration', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-test-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const version = testVersion(appVersion(), commit);
  assert.equal(
    execFileSync('node', [script, 'version', commit, '7'], { encoding: 'utf8' }),
    `version=${version}\nversion-code=${TEST_VERSION_CODE_BASE + 7}\n`
  );
  const file = join(dir, 'test.conf.json');
  execFileSync('node', [script, 'config', commit, '7', file]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), testConfig(version, TEST_VERSION_CODE_BASE + 7));
  assert.deepEqual(testConfig(version, 5), { version, bundle: { android: { versionCode: 5 } } });
  for (const args of [['version', 'main', '7'], ['version', commit, '0'], ['config', commit, '7'], ['publish', commit, '7']]) {
    assert.equal(spawnSync('node', [script, ...args]).status, 1, args.join(' '));
  }
});

test('the desktop matrix holds the chosen platforms only', () => {
  assert.deepEqual(desktopMatrix({ linux: 'true', windows: 'false', macos: 'true' }), [desktopPlatforms.linux, desktopPlatforms.macos]);
  assert.deepEqual(desktopMatrix({ windows: true }), [desktopPlatforms.windows]);
  assert.deepEqual(desktopMatrix({ linux: 'yes', windows: '', macos: undefined }), []);
  assert.equal(
    execFileSync('node', [script, 'desktop', 'false', 'true', 'false'], { encoding: 'utf8' }),
    `desktop=${JSON.stringify([desktopPlatforms.windows])}\ndesktop-count=1\n`
  );
});
