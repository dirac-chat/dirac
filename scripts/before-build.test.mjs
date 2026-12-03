import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beforeBuild } from './before-build.mjs';

const steps = () => {
  const done = [];
  return {
    done,
    prepare: (dir) => done.push(['prepare', dir]),
    buildWeb: () => done.push(['web']),
  };
};

test('an Android build prepares the generated project before the web client', () => {
  const genDir = mkdtempSync(join(tmpdir(), 'gen-android-'));
  mkdirSync(join(genDir, 'app'));
  writeFileSync(join(genDir, 'app/build.gradle.kts'), '');
  const { done, prepare, buildWeb } = steps();
  beforeBuild({ platform: 'android', genDir, prepare, buildWeb });
  assert.deepEqual(done, [['prepare', genDir], ['web']]);
  rmSync(genDir, { recursive: true, force: true });
});

test('an Android build without a generated project stops before building', () => {
  const genDir = join(tmpdir(), 'gen-android-missing');
  const { done, prepare, buildWeb } = steps();
  assert.throws(
    () => beforeBuild({ platform: 'android', genDir, prepare, buildWeb }),
    /tauri android init/
  );
  assert.deepEqual(done, []);
});

test('other builds only build the web client', () => {
  ['linux', 'windows', 'darwin', undefined].forEach((platform) => {
    const { done, prepare, buildWeb } = steps();
    beforeBuild({ platform, genDir: '/nowhere', prepare, buildWeb });
    assert.deepEqual(done, [['web']]);
  });
});
