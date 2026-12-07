import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { androidVersionCode, compareVersions, isTag, isVersion, parseVersion, versionOf } from './version.mjs';

const script = fileURLToPath(new URL('./version.mjs', import.meta.url));

test('takes releases and alpha, beta and rc pre-releases, and nothing looser', () => {
  for (const version of ['0.0.0', '1.9.3', '2.0.0', '10.20.30', '2.0.0-alpha.1', '2.0.0-alpha.10', '2.0.0-beta.3', '2.0.0-rc.12']) {
    assert.ok(isVersion(version), version);
    assert.ok(isTag(`v${version}`), version);
    assert.equal(versionOf(`v${version}`), version);
  }
  for (const text of [
    '', '2', '2.0', 'v2.0.0', '02.0.0', '2.00.0', '2.0.00', '2.0.0-', '2.0.0-alpha', '2.0.0-alpha.0', '2.0.0-alpha.01',
    '2.0.0-Alpha.1', '2.0.0-preview.1', '2.0.0-dev.1', '2.0.0-rc.1.1', '2.0.0-rc-1', '2.0.0+7', '2.0.0-alpha.1+7',
    ' 2.0.0', '2.0.0 ', '2.0.0\n', '9007199254740993.0.0', undefined, 2,
  ]) {
    assert.ok(!isVersion(text), JSON.stringify(text));
  }
  for (const tag of ['2.0.0', 'V2.0.0', 'vv2.0.0', 'v2.0.0-alpha.01']) assert.ok(!isTag(tag), tag);
  assert.deepEqual(parseVersion('2.1.3-beta.4'), { major: 2, minor: 1, patch: 3, stage: 'beta', n: 4 });
  assert.deepEqual(parseVersion('2.1.3'), { major: 2, minor: 1, patch: 3, stage: 'release', n: 0 });
});

const ordered = [
  '1.9.3', '1.10.0-alpha.1', '1.10.0', '2.0.0-alpha.1', '2.0.0-alpha.2', '2.0.0-alpha.9', '2.0.0-alpha.10',
  '2.0.0-beta.1', '2.0.0-beta.2', '2.0.0-rc.1', '2.0.0-rc.10', '2.0.0', '2.0.1-alpha.1', '2.0.1', '2.1.0', '10.0.0',
];

test('orders versions as semver does, alpha.9 before alpha.10 and every pre-release before its release', () => {
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = 0; j < ordered.length; j += 1) {
      assert.equal(Math.sign(compareVersions(ordered[i], ordered[j])), Math.sign(i - j), `${ordered[i]} against ${ordered[j]}`);
    }
  }
  assert.equal(compareVersions('v2.0.0-rc.1', '2.0.0-rc.1'), 0);
  assert.throws(() => compareVersions('2.0.0', '2.0.0-preview.1'), /not a release version/);
});

test('Android versionCodes rise with every version, pre-releases included, within Android\'s limit', () => {
  const codes = ordered.map(androidVersionCode);
  for (let i = 1; i < codes.length; i += 1) assert.ok(codes[i] > codes[i - 1], `${ordered[i]} above ${ordered[i - 1]}`);
  assert.equal(androidVersionCode('2.0.0-alpha.1'), 200_000_001);
  assert.equal(androidVersionCode('v2.0.0-beta.1'), 200_000_301);
  assert.equal(androidVersionCode('2.0.0-rc.1'), 200_000_601);
  assert.equal(androidVersionCode('2.0.0'), 200_000_999);
  // Above every code Tauri's default scheme (major * 1000000 + minor * 1000 + patch) ever gave a 2.x.
  assert.ok(androidVersionCode('2.0.0-alpha.1') > 2 * 1000000 + 999 * 1000 + 999);
  // Below the test builds' codes (1,000,000,000 and up), though those are another app.
  assert.ok(androidVersionCode('9.99.999') < 1_000_000_000);
  // The largest each part can be.
  assert.equal(androidVersionCode('20.99.999-alpha.299'), 2_099_999_299);
  assert.equal(androidVersionCode('20.99.999-beta.299'), 2_099_999_599);
  assert.equal(androidVersionCode('20.99.999-rc.398'), 2_099_999_998);
  assert.equal(androidVersionCode('20.99.999'), 2_099_999_999);
  for (const [version, error] of [
    ['21.0.0', /above Android's limit/], ['2.100.0', /minor above 99/], ['2.0.1000', /patch above 999/],
    ['2.0.0-alpha.300', /alpha number above 299/], ['2.0.0-beta.300', /beta number above 299/],
    ['2.0.0-rc.399', /rc number above 398/], ['2.0.0-preview.1', /not a release version/],
  ]) {
    assert.throws(() => androidVersionCode(version), error, version);
  }
});

test('the command line prints the code and writes the Tauri configuration', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(execFileSync('node', [script, 'android-code', 'v2.0.0-alpha.2'], { encoding: 'utf8' }), '200000002\n');
  const file = join(dir, 'code.json');
  execFileSync('node', [script, 'android-config', 'v2.0.0', file]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { bundle: { android: { versionCode: 200_000_999 } } });
  for (const args of [['android-code', 'v2.0.0-preview.1'], ['android-config', 'v2.0.0'], ['android-code']]) {
    assert.equal(spawnSync('node', [script, ...args]).status, 1, args.join(' '));
  }
});
