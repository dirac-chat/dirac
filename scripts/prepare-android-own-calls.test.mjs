import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PINNED, prepareAndroidOwnCalls } from './prepare-android-own-calls.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const template = 'android {\n}\n// what others add\n';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'dirac-own-calls-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'app'));
  const build = join(root, 'app/build.gradle.kts');
  writeFileSync(build, template);
  const guard = join(root, 'buildSrc/src/main/java/chat/dirac/calls/GuardDisposedPeer.kt');
  return { root, gradle: () => readFileSync(build, 'utf8'), guarded: () => existsSync(guard) };
}

test('a build with its own calls guards the peer connection, once however often it is prepared', (t) => {
  const { root, gradle, guarded } = project(t);
  prepareAndroidOwnCalls(root, 'own');
  const once = gradle();
  assert.ok(once.startsWith(template));
  assert.match(once, /transformClassesWith\(\s*chat\.dirac\.calls\.GuardDisposedPeer/);
  Object.entries(PINNED).forEach(([file, hash]) => {
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.ok(once.includes(`"${file}" to "${hash}"`));
  });
  assert.ok(guarded());
  prepareAndroidOwnCalls(root, 'own');
  assert.equal(gradle(), once);
});

test('any other build is left as it is, also where one with its own calls was prepared before', (t) => {
  const { root, gradle, guarded } = project(t);
  prepareAndroidOwnCalls(root, 'element');
  assert.equal(gradle(), template);
  prepareAndroidOwnCalls(root, 'own');
  prepareAndroidOwnCalls(root, 'element');
  assert.equal(gradle(), template);
  assert.ok(!guarded());
});

test('the plugin asks for the LiveKit version the guard was written for', () => {
  const plugin = read('src-tauri/plugins/tauri-plugin-own-calls/android/build.gradle.kts');
  const version = plugin.match(/"io\.livekit:livekit-android:([^"]+)"/)[1];
  assert.ok(Object.hasOwn(PINNED, `livekit-android-${version}.aar`));
});
