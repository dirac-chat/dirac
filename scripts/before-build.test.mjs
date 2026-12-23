import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { beforeBuild, beforeDev, devServerArgs, isAndroid } from './before-build.mjs';

const steps = () => {
  const done = [];
  return {
    done,
    prepare: (dir) => done.push(['prepare', dir]),
    buildWeb: () => done.push(['web']),
    startWeb: () => done.push(['serve']),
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

test('an iOS build prepares the Xcode project before the web client, and leaves Android alone', () => {
  const { done, prepare, buildWeb, startWeb } = steps();
  const prepareApple = () => done.push(['prepare apple']);
  beforeBuild({ platform: 'ios', genDir: '/nowhere', prepare, prepareApple, buildWeb });
  beforeDev({ platform: 'ios', genDir: '/nowhere', prepare, prepareApple, startWeb });
  assert.deepEqual(done, [['prepare apple'], ['web'], ['prepare apple'], ['serve']]);
});

test('other builds only build the web client', () => {
  ['linux', 'windows', 'darwin', undefined].forEach((platform) => {
    const { done, prepare, buildWeb } = steps();
    const prepareApple = () => done.push(['prepare apple']);
    beforeBuild({ platform, genDir: '/nowhere', prepare, prepareApple, buildWeb });
    assert.deepEqual(done, [['web']]);
  });
});

test('an Android dev run prepares the generated project before serving the web client', () => {
  const genDir = mkdtempSync(join(tmpdir(), 'gen-android-'));
  mkdirSync(join(genDir, 'app'));
  writeFileSync(join(genDir, 'app/build.gradle.kts'), '');
  const { done, prepare, startWeb } = steps();
  beforeDev({ platform: 'android', genDir, prepare, startWeb });
  assert.deepEqual(done, [['prepare', genDir], ['serve']]);
  rmSync(genDir, { recursive: true, force: true });
  // Without a generated project it stops first.
  const missing = steps();
  assert.throws(
    () =>
      beforeDev({
        platform: 'android',
        genDir,
        prepare: missing.prepare,
        startWeb: missing.startWeb,
      }),
    /tauri android init/
  );
  assert.deepEqual(missing.done, []);
});

test('other dev runs only serve the web client', () => {
  ['linux', 'windows', 'darwin', undefined].forEach((platform) => {
    const { done, prepare, startWeb } = steps();
    beforeDev({ platform, genDir: '/nowhere', prepare, startWeb });
    assert.deepEqual(done, [['serve']]);
  });
});

test('Tauri runs these steps before every build and every dev run', () => {
  const config = JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../src-tauri/tauri.conf.json'),
      'utf8'
    )
  );
  assert.equal(config.build.beforeBuildCommand, 'node scripts/before-build.mjs');
  assert.equal(config.build.beforeDevCommand, 'node scripts/before-build.mjs dev');
});

test('32-bit ARM builds are Android too', () => {
  assert.ok(isAndroid('android'));
  assert.ok(isAndroid('androideabi'));
  ['linux', 'windows', 'darwin', 'ios', undefined].forEach((platform) =>
    assert.equal(isAndroid(platform), false, String(platform))
  );
  const genDir = mkdtempSync(join(tmpdir(), 'gen-android-'));
  mkdirSync(join(genDir, 'app'));
  writeFileSync(join(genDir, 'app/build.gradle.kts'), '');
  const { done, prepare, startWeb } = steps();
  beforeDev({ platform: 'androideabi', genDir, prepare, startWeb });
  assert.deepEqual(done, [['prepare', genDir], ['serve']]);
  rmSync(genDir, { recursive: true, force: true });
});

test('the dev hook hands its arguments to the dev server', () => {
  assert.deepEqual(devServerArgs(['node', 'before-build.mjs', 'dev']), ['start']);
  assert.deepEqual(
    devServerArgs([
      'node',
      'before-build.mjs',
      'dev',
      '--host',
      '127.0.0.1',
      '--port',
      '8090',
      '--strictPort',
    ]),
    ['start', '--', '--host', '127.0.0.1', '--port', '8090', '--strictPort']
  );
});
